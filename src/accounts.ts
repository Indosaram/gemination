import { Database, SQLiteError } from "bun:sqlite";
import { existsSync, lstatSync, readdirSync, readFileSync, rmSync, statSync } from "node:fs";
import { basename, dirname, join, resolve } from "node:path";
import * as z from "zod/v4";
import {
  atomicWriteFile,
  defaultConfig,
  ensureDirSecure,
  getConfigDir,
  loadConfig,
  PROFILE_NAME_RE,
  saveConfig,
} from "./config.ts";
import {
  type BrowserKind,
  discoverBrowserProfiles,
  type DiscoveredProfile,
  getBrowserDriver,
  type OpenResult,
} from "./browser-driver.ts";
import { openGeminiLoginWindow } from "./browser-launcher.ts";
import type { BrowserOptions } from "./chromium-settings.ts";
import { getRotationCore, type RotationCoreClient } from "./rotation-client.ts";

/**
 * Multi-account registry, rotation policy, and quota-recovery polling for Gemini Web accounts.
 *
 * One Google account = one config profile directory (`<base>/profiles/<name>`) = one browser profile
 * binding (a Chromium `--user-data-dir` or an existing browser profile the user already signed in
 * to). The base config directory itself is the implicit `default` account, so a single-account
 * install keeps working unchanged.
 *
 * Persistence lives here (JSON at 0600, no credentials); the hot paths — selection, cooldown math,
 * failure classification, status snapshot, work-context merge — run in the Rust `rotation-core`
 * sidecar so there is exactly one implementation of the policy.
 */

export const ACCOUNTS_FILENAME = "accounts.json";
export const WORK_CONTEXT_FILENAME = "work-contexts.json";
export const DEFAULT_ACCOUNT = "default";
export const ACCOUNTS_FILE_VERSION = 1;

export const DEFAULT_ROTATION_POLL_INTERVAL_MS = 60_000;
export const DEFAULT_ROTATION_POLL_MAX_INTERVAL_MS = 900_000;
export const DEFAULT_ROTATION_WAIT_MAX_MS = 600_000;

export type FailureSignal =
  | "quota_exceeded"
  | "rate_limited"
  | "login_expired"
  | "blocked"
  | "unknown";

export type CooldownSource = "retry-after" | "backoff";

export type LoginState = "unknown" | "profile-present" | "signed-in-hint" | "reauth-required";

export interface AccountRecord {
  lastSuccessAt?: number;
  lastFailureAt?: number;
  lastFailureSignal?: FailureSignal;
  consecutiveFailures: number;
  cooldownUntil?: number;
  cooldownSource?: CooldownSource;
  requiresReauth?: boolean;
  browser?: BrowserKind;
  profileRef?: string;
  profileLabel?: string;
  loginState?: LoginState;
}

export interface RotationPolicy {
  pollIntervalMs: number;
  pollMaxIntervalMs: number;
  waitMaxMs: number;
}

export interface AccountsFile {
  version: typeof ACCOUNTS_FILE_VERSION;
  rotationEnabled: boolean;
  active: string | null;
  order: string[];
  accounts: Record<string, AccountRecord>;
  policy: RotationPolicy;
}

export interface AccountStatus {
  name: string;
  configDir: string;
  browserProfileDir: string;
  browserProfileInitialized: boolean;
  active: boolean;
  selected: boolean;
  available: boolean;
  lastSuccessAt: string | null;
  lastFailureAt: string | null;
  lastFailureSignal: FailureSignal | null;
  consecutiveFailures: number;
  cooldownUntil: string | null;
  cooldownSource: CooldownSource | null;
  cooldownRemainingMs: number;
  requiresReauth: boolean;
  browser?: BrowserKind;
  profileRef?: string;
  profileLabel?: string;
  loginState?: LoginState;
}

export type RotationState = "ready" | "waiting_for_quota" | "no-accounts";

export interface AccountsSnapshot {
  baseDir: string;
  profilesRoot: string;
  rotationEnabled: boolean;
  state: RotationState;
  active: string | null;
  selected: string | null;
  selectionReason: "no-accounts" | "active" | "rotated" | "all-cooling";
  nextRetryAt: string | null;
  policy: RotationPolicy;
  accounts: AccountStatus[];
}

export const COOLDOWN_POLICY: Record<FailureSignal, { baseMs: number; capMs: number }> = {
  quota_exceeded: { baseMs: 30 * 60_000, capMs: 6 * 3_600_000 },
  rate_limited: { baseMs: 60_000, capMs: 30 * 60_000 },
  login_expired: { baseMs: 12 * 3_600_000, capMs: 24 * 3_600_000 },
  blocked: { baseMs: 15 * 60_000, capMs: 2 * 3_600_000 },
  unknown: { baseMs: 5 * 60_000, capMs: 60 * 60_000 },
};

const SIGNAL_LABELS: Record<FailureSignal, string> = {
  quota_exceeded: "한도/쿼터 초과",
  rate_limited: "요청 제한(429)",
  login_expired: "로그인 만료",
  blocked: "차단/캡차",
  unknown: "알 수 없음",
};

export function getSignalLabel(signal: FailureSignal): string {
  return SIGNAL_LABELS[signal];
}

export function isValidAccountName(name: string): boolean {
  const trimmed = name.trim();
  return PROFILE_NAME_RE.test(trimmed) && !trimmed.includes("..");
}

/** Base config directory that owns `profiles/`, resolved from either the base dir or a profile dir. */
export function getAccountsBaseDir(configDir?: string): string {
  const dir = configDir?.trim() ? resolve(configDir) : getConfigDir();
  return basename(dirname(dir)) === "profiles" ? dirname(dirname(dir)) : dir;
}

export function getProfilesRoot(baseDir: string): string {
  return join(baseDir, "profiles");
}

export function getAccountConfigDir(baseDir: string, name: string): string {
  return name === DEFAULT_ACCOUNT ? baseDir : join(getProfilesRoot(baseDir), name);
}

export function getAccountBrowserProfileDir(baseDir: string, name: string): string {
  return join(getAccountConfigDir(baseDir, name), "browser-profile");
}

function isBrowserProfileInitialized(profileDir: string): boolean {
  return existsSync(join(profileDir, "Default")) || existsSync(join(profileDir, "Local State"));
}

export function getAccountsFilePath(baseDir: string): string {
  return join(baseDir, ACCOUNTS_FILENAME);
}

export function defaultRotationPolicy(overrides: Partial<RotationPolicy> = {}): RotationPolicy {
  return {
    pollIntervalMs: overrides.pollIntervalMs ?? DEFAULT_ROTATION_POLL_INTERVAL_MS,
    pollMaxIntervalMs: overrides.pollMaxIntervalMs ?? DEFAULT_ROTATION_POLL_MAX_INTERVAL_MS,
    waitMaxMs: overrides.waitMaxMs ?? DEFAULT_ROTATION_WAIT_MAX_MS,
  };
}

function emptyAccountsFile(): AccountsFile {
  return {
    version: ACCOUNTS_FILE_VERSION,
    rotationEnabled: true,
    active: null,
    order: [],
    accounts: {},
    policy: defaultRotationPolicy(),
  };
}

function parseSignal(value: unknown): FailureSignal | undefined {
  return value === "quota_exceeded"
    || value === "rate_limited"
    || value === "login_expired"
    || value === "blocked"
    || value === "unknown"
    ? value
    : undefined;
}

function parseLoginState(value: unknown): LoginState | undefined {
  return value === "unknown"
    || value === "profile-present"
    || value === "signed-in-hint"
    || value === "reauth-required"
    ? value
    : undefined;
}

function parseRecord(value: unknown): AccountRecord {
  const raw = (value && typeof value === "object" ? value : {}) as Record<string, unknown>;
  const record: AccountRecord = {
    consecutiveFailures:
      typeof raw.consecutiveFailures === "number" && raw.consecutiveFailures >= 0
        ? Math.floor(raw.consecutiveFailures)
        : 0,
  };
  if (typeof raw.lastSuccessAt === "number") record.lastSuccessAt = raw.lastSuccessAt;
  if (typeof raw.lastFailureAt === "number") record.lastFailureAt = raw.lastFailureAt;
  const signal = parseSignal(raw.lastFailureSignal);
  if (signal) record.lastFailureSignal = signal;
  if (typeof raw.cooldownUntil === "number") record.cooldownUntil = raw.cooldownUntil;
  if (raw.cooldownSource === "retry-after" || raw.cooldownSource === "backoff") {
    record.cooldownSource = raw.cooldownSource;
  }
  if (raw.requiresReauth === true) record.requiresReauth = true;
  if (raw.browser === "chromium" || raw.browser === "safari") record.browser = raw.browser;
  if (typeof raw.profileRef === "string" && raw.profileRef.trim()) record.profileRef = raw.profileRef;
  if (typeof raw.profileLabel === "string" && raw.profileLabel.trim()) record.profileLabel = raw.profileLabel;
  const loginState = parseLoginState(raw.loginState);
  if (loginState) record.loginState = loginState;
  return record;
}

function parsePolicy(value: unknown): RotationPolicy {
  const raw = (value && typeof value === "object" ? value : {}) as Record<string, unknown>;
  const positive = (input: unknown): number | undefined =>
    typeof input === "number" && Number.isFinite(input) && input > 0 ? Math.floor(input) : undefined;
  return defaultRotationPolicy({
    pollIntervalMs: positive(raw.pollIntervalMs),
    pollMaxIntervalMs: positive(raw.pollMaxIntervalMs),
    waitMaxMs: positive(raw.waitMaxMs),
  });
}

/** Tolerant reader: a missing or corrupt registry degrades to defaults, never throws. */
export function readAccountsFile(baseDir: string): AccountsFile {
  const path = getAccountsFilePath(baseDir);
  if (!existsSync(path)) return emptyAccountsFile();
  try {
    const raw = JSON.parse(readFileSync(path, "utf8")) as Record<string, unknown>;
    const file = emptyAccountsFile();
    file.rotationEnabled = raw.rotationEnabled !== false;
    file.active = typeof raw.active === "string" && isValidAccountName(raw.active) ? raw.active : null;
    file.order = Array.isArray(raw.order)
      ? raw.order.filter((item): item is string => typeof item === "string" && isValidAccountName(item))
      : [];
    file.policy = parsePolicy(raw.policy);
    if (raw.accounts && typeof raw.accounts === "object") {
      for (const [name, value] of Object.entries(raw.accounts as Record<string, unknown>)) {
        if (!isValidAccountName(name)) continue;
        file.accounts[name] = parseRecord(value);
      }
    }
    return file;
  } catch {
    return emptyAccountsFile();
  }
}

export function writeAccountsFile(baseDir: string, file: AccountsFile): string {
  const path = getAccountsFilePath(baseDir);
  atomicWriteFile(path, `${JSON.stringify(file, null, 2)}\n`, 0o600);
  return path;
}

/** Account names present on disk: `default` first, then profile directories in sorted order. */
export function listAccountNames(baseDir: string): string[] {
  const profilesRoot = getProfilesRoot(baseDir);
  const names = [DEFAULT_ACCOUNT];
  if (!existsSync(profilesRoot)) return names;
  let entries: string[] = [];
  try {
    entries = readdirSync(profilesRoot);
  } catch {
    return names;
  }
  for (const entry of entries.sort()) {
    if (!isValidAccountName(entry)) continue;
    try {
      if (!statSync(join(profilesRoot, entry)).isDirectory()) continue;
    } catch {
      continue;
    }
    names.push(entry);
  }
  return names;
}

/**
 * Accounts that take part in rotation.
 *
 * The roster is the registered order filtered to accounts that still exist on disk, plus any
 * profile directory nobody registered yet. A single-account install (nothing registered) keeps
 * serving `default`, so upgrading changes nothing. `default` stays in the roster once registered,
 * which is why creating or attaching an account registers `default` too.
 */
export function getRotationRoster(baseDir: string, file: AccountsFile = readAccountsFile(baseDir)): string[] {
  const onDisk = listAccountNames(baseDir);
  const registered = file.order.filter((name) => onDisk.includes(name));
  if (registered.length === 0) return onDisk;
  const roster = [...registered];
  for (const name of onDisk) {
    // `default` only rotates when it is registered; it is always on disk.
    if (name === DEFAULT_ACCOUNT || roster.includes(name)) continue;
    roster.push(name);
  }
  return roster;
}

function profileMetaFor(baseDir: string, names: string[]): Record<string, {
  configDir: string;
  browserProfileDir: string;
  browserProfileInitialized: boolean;
}> {
  const meta: Record<string, { configDir: string; browserProfileDir: string; browserProfileInitialized: boolean }> = {};
  for (const name of names) {
    const browserProfileDir = getAccountBrowserProfileDir(baseDir, name);
    meta[name] = {
      configDir: getAccountConfigDir(baseDir, name),
      browserProfileDir,
      browserProfileInitialized: isBrowserProfileInitialized(browserProfileDir),
    };
  }
  return meta;
}

/** Rust-facing view of the registry. Field names match the core's serde contract. */
function toCoreState(file: AccountsFile): Record<string, unknown> {
  return {
    version: file.version,
    rotationEnabled: file.rotationEnabled,
    active: file.active,
    order: file.order,
    accounts: file.accounts,
  };
}

/** Merge the core's updated state back into the persisted file, keeping policy and unknown fields. */
function applyCoreState(file: AccountsFile, updated: unknown): AccountsFile {
  const next = (updated && typeof updated === "object" ? updated : {}) as Record<string, unknown>;
  // The core's records are authoritative: a cleared cooldown is omitted from its JSON, so merging
  // the previous record back in would resurrect the stale cooldown.
  const accounts: Record<string, AccountRecord> = {};
  if (next.accounts && typeof next.accounts === "object") {
    for (const [name, value] of Object.entries(next.accounts as Record<string, unknown>)) {
      if (!isValidAccountName(name)) continue;
      accounts[name] = parseRecord(value);
    }
  }
  return {
    ...file,
    rotationEnabled: next.rotationEnabled === false ? false : true,
    active: typeof next.active === "string" && isValidAccountName(next.active) ? next.active : null,
    order: Array.isArray(next.order)
      ? next.order.filter((item): item is string => typeof item === "string" && isValidAccountName(item))
      : file.order,
    accounts: Object.keys(accounts).length > 0 ? accounts : file.accounts,
  };
}

function core(client?: RotationCoreClient): RotationCoreClient {
  return client ?? getRotationCore();
}

export function buildAccountsSnapshot(
  baseDir: string,
  file: AccountsFile,
  names: string[],
  now: number,
  client?: RotationCoreClient,
): Promise<AccountsSnapshot> {
  return core(client).snapshot<AccountsSnapshot>({
    baseDir,
    profilesRoot: getProfilesRoot(baseDir),
    state: toCoreState(file),
    names,
    profiles: profileMetaFor(baseDir, names),
    now,
    policy: file.policy,
  });
}

export async function getAccountsSnapshot(configDir?: string, now = Date.now()): Promise<AccountsSnapshot> {
  const baseDir = getAccountsBaseDir(configDir);
  const file = readAccountsFile(baseDir);
  return buildAccountsSnapshot(baseDir, file, getRotationRoster(baseDir), now);
}

export function setRotationEnabled(baseDir: string, enabled: boolean): AccountsFile {
  const file = readAccountsFile(baseDir);
  file.rotationEnabled = enabled;
  writeAccountsFile(baseDir, file);
  return file;
}

export function setRotationPolicy(baseDir: string, patch: Partial<RotationPolicy>): AccountsFile {
  const file = readAccountsFile(baseDir);
  file.policy = defaultRotationPolicy({ ...file.policy, ...patch });
  writeAccountsFile(baseDir, file);
  return file;
}

export function activateAccount(baseDir: string, name: string): AccountsFile {
  const names = getRotationRoster(baseDir);
  if (!names.includes(name)) {
    throw new Error(`Unknown account "${name}". Known accounts: ${names.join(", ")}`);
  }
  const file = readAccountsFile(baseDir);
  file.active = name;
  if (!file.order.includes(name)) file.order.push(name);
  writeAccountsFile(baseDir, file);
  return file;
}

/**
 * Register an account for rotation. `default` joins the order the first time another account is
 * added, so the account that was already in use is not silently dropped from the rotation.
 */
function registerAccount(file: AccountsFile, name: string): void {
  if (file.order.length === 0 && !file.order.includes(DEFAULT_ACCOUNT)) {
    file.order.push(DEFAULT_ACCOUNT);
  }
  if (!file.order.includes(name)) file.order.push(name);
  if (!file.active) file.active = name;
}

export interface CreateAccountOptions {
  /** Bind an existing browser profile instead of the Gemination-owned dedicated profile. */
  profileRef?: string;
  browser?: BrowserKind;
  chromiumUserDataDir?: string;
}

export function createAccount(
  baseDir: string,
  name: string,
  options: CreateAccountOptions = {},
): { name: string; configDir: string; profileRef?: string } {
  const trimmed = name.trim();
  if (!isValidAccountName(trimmed)) {
    throw new Error(
      `Invalid account name "${name}". Use 1-48 alphanumeric, '.', '_', or '-' characters starting with a letter or digit.`,
    );
  }
  if (trimmed === DEFAULT_ACCOUNT) {
    throw new Error(`"${DEFAULT_ACCOUNT}" is the implicit base account and always exists.`);
  }
  const configDir = getAccountConfigDir(baseDir, trimmed);
  if (existsSync(configDir)) {
    throw new Error(`Account "${trimmed}" already exists at ${configDir}`);
  }

  let profile: (DiscoveredProfile & { browser: BrowserKind }) | undefined;
  if (options.profileRef) {
    const discovery = discoverBrowserProfiles({ chromiumUserDataDir: options.chromiumUserDataDir });
    profile = discovery.profiles.find((item) => item.ref === options.profileRef);
    if (!profile) {
      throw new Error(
        `Unknown browser profile "${options.profileRef}". Available: ${discovery.profiles.map((p) => p.ref).join(", ") || "(none)"}`,
      );
    }
  }

  ensureDirSecure(getProfilesRoot(baseDir));
  ensureDirSecure(configDir);
  // New accounts inherit the base workspace roots so every account serves the same work.
  const base = loadConfig(baseDir);
  saveConfig({ ...defaultConfig(), roots: base.roots, port: base.port }, configDir);

  const file = readAccountsFile(baseDir);
  const record: AccountRecord = { consecutiveFailures: 0 };
  if (profile) {
    record.browser = profile.browser;
    record.profileRef = profile.ref;
    record.profileLabel = profile.label;
    record.loginState = profile.signedInHint ? "signed-in-hint" : "profile-present";
  }
  file.accounts[trimmed] = record;
  registerAccount(file, trimmed);
  writeAccountsFile(baseDir, file);
  return { name: trimmed, configDir, profileRef: profile?.ref };
}
/**
 * Map a browser profile the user already signed in to an account. No new login is created and no
 * cookie is read: only the profile's identity and a read-only login hint are stored.
 */
export function attachProfile(
  baseDir: string,
  name: string,
  profileRef: string,
  options: { chromiumUserDataDir?: string } = {},
): { account: string; profileRef: string; label: string; signedInHint: boolean } {
  const names = getRotationRoster(baseDir);
  if (!names.includes(name)) {
    throw new Error(`Unknown account "${name}". Known accounts: ${names.join(", ")}`);
  }
  const discovery = discoverBrowserProfiles({ chromiumUserDataDir: options.chromiumUserDataDir });
  const profile = discovery.profiles.find((item) => item.ref === profileRef);
  if (!profile) {
    throw new Error(
      `Unknown browser profile "${profileRef}". Available: ${discovery.profiles.map((p) => p.ref).join(", ") || "(none)"}`,
    );
  }
  const file = readAccountsFile(baseDir);
  const record = file.accounts[name] ?? { consecutiveFailures: 0 };
  record.browser = profile.browser;
  record.profileRef = profile.ref;
  record.profileLabel = profile.label;
  record.loginState = profile.signedInHint ? "signed-in-hint" : "profile-present";
  file.accounts[name] = record;
  registerAccount(file, name);
  writeAccountsFile(baseDir, file);
  return { account: name, profileRef: profile.ref, label: profile.label, signedInHint: profile.signedInHint };
}

export function removeAccount(baseDir: string, name: string): { removed: boolean; configDir: string } {
  const trimmed = name.trim();
  if (trimmed === DEFAULT_ACCOUNT) {
    throw new Error(`Cannot remove the implicit "${DEFAULT_ACCOUNT}" account.`);
  }
  if (!isValidAccountName(trimmed)) {
    throw new Error(`Invalid account name "${name}".`);
  }
  const configDir = getAccountConfigDir(baseDir, trimmed);
  if (!existsSync(configDir)) {
    throw new Error(`Unknown account "${trimmed}".`);
  }
  rmSync(configDir, { recursive: true, force: true });

  const file = readAccountsFile(baseDir);
  delete file.accounts[trimmed];
  file.order = file.order.filter((item) => item !== trimmed);
  if (file.active === trimmed) {
    file.active = listAccountNames(baseDir)[0] ?? null;
  }
  writeAccountsFile(baseDir, file);
  return { removed: true, configDir };
}

export async function recordAccountSuccess(
  baseDir: string,
  name: string,
  now = Date.now(),
  client?: RotationCoreClient,
): Promise<AccountsSnapshot> {
  const names = getRotationRoster(baseDir);
  if (!names.includes(name)) {
    throw new Error(`Unknown account "${name}". Known accounts: ${names.join(", ")}`);
  }
  const file = readAccountsFile(baseDir);
  const updated = await core(client).success<unknown>({ state: toCoreState(file), account: name, now });
  const next = applyCoreState(file, updated);
  writeAccountsFile(baseDir, next);
  return buildAccountsSnapshot(baseDir, next, names, now, client);
}

export interface ReportInput {
  signal?: string;
  status?: number;
  text?: string;
  retryAfterMs?: number;
  retryAfterSeconds?: number;
}

/** Report a real failure for one account; the core classifies the signal when it is not named. */
export async function reportAccountFailure(
  baseDir: string,
  name: string,
  input: ReportInput,
  now = Date.now(),
  client?: RotationCoreClient,
): Promise<{ snapshot: AccountsSnapshot; signal: FailureSignal }> {
  const names = getRotationRoster(baseDir);
  if (!names.includes(name)) {
    throw new Error(`Unknown account "${name}". Known accounts: ${names.join(", ")}`);
  }
  const file = readAccountsFile(baseDir);
  const retryAfterMs = typeof input.retryAfterMs === "number"
    ? input.retryAfterMs
    : typeof input.retryAfterSeconds === "number"
      ? input.retryAfterSeconds * 1_000
      : undefined;
  const result = await core(client).failure<{ signal: FailureSignal; state: unknown }>({
    state: toCoreState(file),
    account: name,
    signal: input.signal,
    status: input.status,
    text: input.text,
    retryAfterMs,
    now,
  });
  const next = applyCoreState(file, result.state);
  if (result.signal === "login_expired") {
    next.accounts[name] = { ...next.accounts[name], loginState: "reauth-required" };
  }
  writeAccountsFile(baseDir, next);
  const snapshot = await buildAccountsSnapshot(baseDir, next, names, now, client);
  return { snapshot, signal: result.signal };
}

/** Open Gemini Web in the account's browser profile (browser-agnostic). */
export function openAccountBrowser(
  baseDir: string,
  name: string,
  url: string,
  options: BrowserOptions & { chromiumUserDataDir?: string } = {},
): OpenResult {
  const names = getRotationRoster(baseDir);
  if (!names.includes(name)) {
    throw new Error(`Unknown account "${name}". Known accounts: ${names.join(", ")}`);
  }
  // Explicit gateway selection always opens a dedicated login, never the
  // daily browser profile that may be attached for manual use.
  if (options.browser || options.browserBin || options.browserProfileDir || process.env.GEMINATION_BROWSER || process.env.GEMINATION_BROWSER_PROFILE_DIR) {
    const login = openGeminiLoginWindow(getAccountConfigDir(baseDir, name), { ...options, url });
    return { opened: login.opened, mechanism: login.opened ? "chromium-user-data-dir" : "skipped", profilePath: login.profileDir };
  }
  const file = readAccountsFile(baseDir);
  const record = file.accounts[name];
  const kind: BrowserKind = record?.browser ?? "chromium";
  const driver = getBrowserDriver(kind, { chromiumUserDataDir: options.chromiumUserDataDir });
  if (record?.profileRef) {
    return driver.open({ ref: record.profileRef, url });
  }
  // No discovered profile bound: use the Gemination-owned dedicated profile (Chromium only).
  if (kind === "safari") {
    return driver.open({ url });
  }
  return driver.open({ dedicatedDir: getAccountBrowserProfileDir(baseDir, name), url });
}

/** Classify a real failure signal (delegates to the Rust core so one policy exists). */
export async function classifyFailureSignal(
  input: { signal?: string; status?: number; text?: string },
  client?: RotationCoreClient,
): Promise<FailureSignal> {
  return (await core(client).classify(input)) as FailureSignal;
}

/** Account whose browser profile should open Gemini Web next (falls back to the sticky pointer). */
export async function resolveActiveAccountName(configDir?: string, now = Date.now()): Promise<string> {
  const baseDir = getAccountsBaseDir(configDir);
  const file = readAccountsFile(baseDir);
  const names = getRotationRoster(baseDir);
  const selection = await core().select<{ account: string | null }>({
    state: toCoreState(file),
    names,
    now,
  });
  if (selection.account) return selection.account;
  if (file.active && names.includes(file.active)) return file.active;
  return DEFAULT_ACCOUNT;
}

export interface WaitForRecoveryOptions {
  policy?: Partial<RotationPolicy>;
  /** Clock seam for deterministic tests. */
  now?: () => number;
  /** Sleep seam for deterministic tests. */
  sleep?: (ms: number) => Promise<void>;
  /**
   * Real recovery check for one account whose cooldown expired. Returning false keeps the account
   * out of this wait window, so recovery is never inferred from the clock alone.
   */
  probe?: (account: string, record: AccountRecord | undefined) => boolean | Promise<boolean>;
  client?: RotationCoreClient;
}

export type WaitForRecoveryResult =
  | {
    ok: true;
    account: string;
    /** True only when recorded success evidence (or a probe) confirmed recovery. */
    verified: boolean;
    waitedMs: number;
    attempts: number;
    snapshot: AccountsSnapshot;
  }
  | {
    ok: false;
    reason: "timeout";
    state: "waiting_for_quota";
    retryAfter: string | null;
    retryAfterMs: number;
    waitedMs: number;
    attempts: number;
    snapshot: AccountsSnapshot;
  }
  | { ok: false; reason: "no-accounts"; state: "no-accounts"; snapshot: AccountsSnapshot };

const realSleep = (ms: number): Promise<void> => {
  const { promise, resolve: done } = Promise.withResolvers<void>();
  setTimeout(done, ms);
  return promise;
};

function hasRecoveryEvidence(record: AccountRecord | undefined): boolean {
  if (!record || typeof record.lastFailureAt !== "number") return true;
  return typeof record.lastSuccessAt === "number" && record.lastSuccessAt >= record.lastFailureAt;
}

/**
 * Poll until some account can serve a request, then return it.
 *
 * Every iteration re-reads the registry, so a success/failure reported from the browser side while
 * waiting is honoured. The interval starts at `pollIntervalMs` and doubles to `pollMaxIntervalMs`;
 * sleeps never run past `waitMaxMs`, and a timeout carries `retryAfter` for the caller's error.
 */
export async function waitForAccountRecovery(
  configDir?: string,
  options: WaitForRecoveryOptions = {},
): Promise<WaitForRecoveryResult> {
  const baseDir = getAccountsBaseDir(configDir);
  const file0 = readAccountsFile(baseDir);
  const policy = defaultRotationPolicy({ ...file0.policy, ...options.policy });
  const now = options.now ?? Date.now;
  const sleep = options.sleep ?? realSleep;
  const client = options.client ?? getRotationCore();

  const startedAt = now();
  let attempts = 0;
  let interval = Math.max(1, policy.pollIntervalMs);
  const rejected = new Set<string>();

  for (;;) {
    const at = now();
    const file = readAccountsFile(baseDir);
    const names = getRotationRoster(baseDir);
    const snapshot = await buildAccountsSnapshot(baseDir, file, names, at, client);

    if (snapshot.state === "no-accounts") {
      return { ok: false, reason: "no-accounts", state: "no-accounts", snapshot };
    }

    const attemptable = snapshot.accounts
      .filter((account) => account.available && !rejected.has(account.name))
      .map((account) => account.name);
    const candidate = snapshot.selected && attemptable.includes(snapshot.selected)
      ? snapshot.selected
      : attemptable[0];

    if (candidate) {
      attempts += 1;
      const record = file.accounts[candidate];
      const evidenced = hasRecoveryEvidence(record);
      const confirmed = evidenced || !options.probe ? true : await options.probe(candidate, record);
      if (confirmed) {
        return { ok: true, account: candidate, verified: evidenced, waitedMs: at - startedAt, attempts, snapshot };
      }
      rejected.add(candidate);
      continue;
    }

    const elapsed = at - startedAt;
    const remaining = policy.waitMaxMs - elapsed;
    const earliest = snapshot.nextRetryAt ? Date.parse(snapshot.nextRetryAt) : Number.NaN;
    const untilEarliest = Number.isFinite(earliest) ? Math.max(0, earliest - at) : 0;

    if (remaining <= 0) {
      const finalAt = now();
      const finalSnapshot = await buildAccountsSnapshot(
        baseDir,
        readAccountsFile(baseDir),
        names,
        finalAt,
        client,
      );
      const retryAt = finalSnapshot.nextRetryAt ? Date.parse(finalSnapshot.nextRetryAt) : Number.NaN;
      return {
        ok: false,
        reason: "timeout",
        state: "waiting_for_quota",
        retryAfter: finalSnapshot.nextRetryAt,
        retryAfterMs: Number.isFinite(retryAt) ? Math.max(0, retryAt - finalAt) : 0,
        waitedMs: finalAt - startedAt,
        attempts,
        snapshot: finalSnapshot,
      };
    }

    const pause = Math.min(interval, remaining, untilEarliest > 0 ? untilEarliest : interval);
    await sleep(Math.max(1, pause));
    interval = Math.min(interval * 2, Math.max(policy.pollIntervalMs, policy.pollMaxIntervalMs));
    // A new poll window may re-open accounts a probe rejected earlier.
    rejected.clear();
  }
}

export interface QuotaWaitOutcome {
  ok: boolean;
  account?: string;
  verified?: boolean;
  retryAfter?: string | null;
  retryAfterMs?: number;
  waitedMs?: number;
  attempts?: number;
  state: RotationState;
  error?: string;
  snapshot: AccountsSnapshot;
}

/**
 * Wait for quota recovery, converting a timeout into a caller-facing error that carries
 * `retry_after` — this is what an MCP tool returns instead of hanging forever.
 */
export async function waitForQuotaOrFail(
  configDir?: string,
  options: WaitForRecoveryOptions = {},
): Promise<QuotaWaitOutcome> {
  const result = await waitForAccountRecovery(configDir, options);
  if (result.ok) {
    return {
      ok: true,
      account: result.account,
      verified: result.verified,
      waitedMs: result.waitedMs,
      attempts: result.attempts,
      state: "ready",
      snapshot: result.snapshot,
    };
  }
  if (result.reason === "no-accounts") {
    return {
      ok: false,
      state: "no-accounts",
      error: "등록된 계정이 없습니다. `gemination profiles add <name>`로 계정을 추가하세요.",
      snapshot: result.snapshot,
    };
  }
  const waitMaxMs = options.policy?.waitMaxMs ?? result.snapshot.policy.waitMaxMs;
  const formatDuration = (ms: number): string => {
    const seconds = Math.round(ms / 1_000);
    return seconds >= 120 ? `${Math.round(seconds / 60)}분` : `${seconds}초`;
  };
  return {
    ok: false,
    state: "waiting_for_quota",
    retryAfter: result.retryAfter,
    retryAfterMs: result.retryAfterMs,
    waitedMs: result.waitedMs,
    attempts: result.attempts,
    error:
      `모든 계정이 쿨다운 중입니다. 대기 상한(${formatDuration(waitMaxMs)})을 넘겨 중단했습니다.`
      + ` 가장 빠른 회복 시각: ${result.retryAfter ?? "알 수 없음"} (약 ${formatDuration(result.retryAfterMs)} 후).`
      + ` retry_after=${result.retryAfter ?? ""}`,
    snapshot: result.snapshot,
  };
}

// ---------------------------------------------------------------------------
// Work-scoped context: one record per work key (project/thread), shared across accounts.
// ---------------------------------------------------------------------------

export interface WorkHandoff {
  from: string;
  to: string;
  at: number;
  note?: string;
}

export interface WorkContext {
  workKey: string;
  updatedAt: number;
  lastSuccessAt: number;
  lastAccount: string;
  lastProgressSummary: string;
  openFiles: string[];
  threadId: string;
  handoffs: WorkHandoff[];
}

const storedWorkHandoff = z.object({ from: z.string(), to: z.string(), at: z.int(), note: z.string().optional() });
const workContextPatch = z.object({
  lastProgressSummary: z.string().optional(),
  openFiles: z.array(z.string()).optional(),
  threadId: z.string().optional(),
  lastSuccessAt: z.int().optional(),
  handoff: storedWorkHandoff.optional(),
});
export type WorkContextPatch = z.infer<typeof workContextPatch>;

type WorkContextWriteOptions = {
  readonly account?: string;
  readonly now?: number;
  readonly client?: RotationCoreClient;
};

export function getWorkContextPath(configDir: string): string {
  return join(getAccountsBaseDir(configDir), WORK_CONTEXT_FILENAME);
}

const storedWorkContext = z.object({
  workKey: z.string(),
  updatedAt: z.int().default(0),
  lastSuccessAt: z.int().default(0),
  lastAccount: z.string().default(""),
  lastProgressSummary: z.string().default(""),
  openFiles: z.array(z.string()).default([]),
  threadId: z.string().default(""),
  handoffs: z.array(storedWorkHandoff).default([]),
});

const workContextFile = z.object({
  legacyProfilesImported: z.boolean().optional(),
  legacyProfileContexts: z.unknown().optional(),
  pendingSharedUpdates: z.array(z.tuple([z.string(), z.array(z.object({
    now: z.int(), account: z.string().optional(), patch: workContextPatch,
  }))])).optional(),
  contexts: z.custom<Record<string, unknown>>(value => value !== null && typeof value === "object" && !Array.isArray(value)),
});

// Older versions left a tombstone after folding a profile record into the shared copy.
const pendingLegacyRecord = z.tuple([z.string(), storedWorkContext.nullable()])
  .refine(([key, record]) => record === null || record.workKey === key);
const pendingLegacyProfiles = z.array(z.tuple([z.string(), z.array(pendingLegacyRecord)]))
  .transform((profiles, context) => {
    const pending: LegacyProfileContexts = new Map();
    for (const [profile, entries] of profiles) {
      const records = new Map(entries);
      if (pending.has(profile) || records.size !== entries.length) {
        context.addIssue({ code: "custom", message: "Duplicate legacy profile or work key" });
        return z.NEVER;
      }
      pending.set(profile, records);
    }
    return pending;
  });
type LegacyProfileContexts = Map<string, Map<string, WorkContext | null>>;

class InvalidWorkContextFileError extends Error {
  constructor(readonly path: string, readonly workKey?: string) {
    super(workKey === undefined
      ? `작업 컨텍스트 파일이 손상되었습니다 (${path})`
      : `작업 컨텍스트 레코드 ${JSON.stringify(workKey)}가 손상되었습니다 (${path})`);
    this.name = "InvalidWorkContextFileError";
  }
}

function readWorkContextFile(path: string) {
  try {
    const file = workContextFile.safeParse(JSON.parse(readFileSync(path, "utf8")));
    return file.success ? file.data : null;
  } catch (cause) {
    if (cause instanceof SyntaxError) return null;
    if (cause instanceof Error && "code" in cause && cause.code === "ENOENT") {
      return undefined;
    }
    throw cause;
  }
}

// Legacy snapshots contribute accumulated histories. Shared patches apply through the core.
function mergeLegacyWorkContext(older: WorkContext, newer: WorkContext): WorkContext {
  const handoffs = new Map<string, WorkHandoff>();
  for (const handoff of [...older.handoffs, ...newer.handoffs]) {
    handoffs.set(JSON.stringify([handoff.from, handoff.to, handoff.at, handoff.note]), handoff);
  }
  return {
    ...newer,
    lastSuccessAt: Math.max(older.lastSuccessAt, newer.lastSuccessAt),
    lastAccount: newer.lastAccount || older.lastAccount,
    lastProgressSummary: newer.lastProgressSummary || older.lastProgressSummary,
    threadId: newer.threadId || older.threadId,
    // Use the rotation core's retention limits for the imported histories.
    openFiles: [...new Set([...older.openFiles, ...newer.openFiles])].slice(-64),
    handoffs: [...handoffs.values()].sort((a, b) => a.at - b.at).slice(-32),
  };
}

function parseStoredWorkContext(key: string, value: unknown): WorkContext | undefined {
  const record = storedWorkContext.safeParse(value);
  if (record.success && record.data.workKey === key) return record.data;
}

function tryReadLegacy<T>(read: () => T): T | null {
  try {
    return read();
  } catch (cause) {
    if (cause instanceof Error && "syscall" in cause) return null;
    throw cause;
  }
}

function collectLegacyProfiles(root: string, pending: LegacyProfileContexts): boolean {
  const profiles = tryReadLegacy(() => lstatSync(root, { throwIfNoEntry: false })?.isDirectory()
    ? readdirSync(root, { withFileTypes: true })
    : []);
  if (!profiles) return false;

  let complete = true;
  for (const profile of profiles) {
    if (!profile.isDirectory() || !isValidAccountName(profile.name)) continue;
    const path = join(root, profile.name, WORK_CONTEXT_FILENAME);
    const source = tryReadLegacy(() => lstatSync(path, { throwIfNoEntry: false })?.isFile()
      ? readWorkContextFile(path)
      : undefined);
    if (source === null) {
      complete = false;
      continue;
    }
    if (!source) continue;

    const records = pending.get(profile.name) ?? new Map<string, WorkContext | null>();
    for (const [key, value] of Object.entries(source.contexts)) {
      if (records.has(key)) continue;
      const record = parseStoredWorkContext(key, value);
      if (record) records.set(key, record);
      else complete = false;
    }
    if (records.size) pending.set(profile.name, records);
  }
  return complete;
}

async function readWorkContexts(
  path: string,
  { client, workKey, writeKey }: {
    readonly client?: RotationCoreClient;
    readonly workKey?: string;
    readonly writeKey?: string;
  } = {},
) {
  const shared = readWorkContextFile(path);
  const cached = shared?.legacyProfileContexts === undefined
    ? undefined
    : pendingLegacyProfiles.safeParse(shared.legacyProfileContexts);
  if (writeKey !== undefined && (shared === null || cached?.success === false)) {
    throw new InvalidWorkContextFileError(path);
  }
  const raw = shared?.contexts;
  const stored = new Map<string, WorkContext>();
  const malformedKeys: string[] = [];
  for (const [key, value] of Object.entries(raw ?? {})) {
    const record = parseStoredWorkContext(key, value);
    if (record) stored.set(key, record);
    else if (key === writeKey) throw new InvalidWorkContextFileError(path, key);
    else malformedKeys.push(key);
  }
  if (shared?.legacyProfilesImported) return { contexts: stored, stored, raw };

  // Retain each profile's position in the merge until all eligible sources are imported.
  const pending: LegacyProfileContexts = cached?.success ? cached.data : new Map();
  const profilesComplete = collectLegacyProfiles(getProfilesRoot(dirname(path)), pending);
  const updates = new Map(shared?.pendingSharedUpdates);
  const imported = new Map<string, WorkContext[]>();
  for (const [, records] of [...pending].sort(([a], [b]) => a < b ? -1 : a > b ? 1 : 0)) {
    for (const [key, record] of records) {
      if (!record) continue;
      const history = imported.get(key);
      if (history) history.push(record);
      else imported.set(key, [record]);
    }
  }
  // Keep both copies until the shared record can be repaired and merged.
  const complete = profilesComplete && !malformedKeys.some(key => imported.has(key) || updates.has(key));
  const contexts = complete || (imported.size === 0 && updates.size === 0) ? stored : new Map(stored);
  for (const [key, history] of imported) {
    // On equal timestamps, the shared store wins over the profile copies.
    const current = contexts.get(key);
    if (current) history.push(current);
    history.sort((a, b) => a.updatedAt - b.updatedAt);
    contexts.set(key, history.reduce(mergeLegacyWorkContext));
  }
  // Apply only the fields each shared update wrote, after restoring the ordered legacy snapshots.
  for (const [key, history] of updates) {
    if (workKey !== undefined && key !== workKey) continue;
    let previous = contexts.get(key);
    for (const update of history) {
      previous = await core(client).contextMerge<WorkContext>({ workKey: key, previous, ...update });
    }
    if (previous) contexts.set(key, previous);
  }
  return { contexts, stored, raw, pending: complete ? undefined : { profiles: pending, updates } };
}

/** Record progress for a work key. The merge (file de-dup, tail trimming, handoff log) runs in Rust. */
export function recordWorkContext(
  configDir: string,
  workKey: string,
  patch: WorkContextPatch,
  options: WorkContextWriteOptions = {},
): Promise<WorkContext> {
  return updateWorkContext(configDir, workKey, { ...options, patchFor: () => patch });
}

async function updateWorkContext(
  configDir: string,
  workKey: string,
  options: WorkContextWriteOptions & {
    readonly patchFor: (previous: WorkContext | undefined, now: number) => WorkContextPatch;
  },
): Promise<WorkContext> {
  const key = workKey.trim();
  if (!key) throw new Error("작업 키(work key)가 필요합니다.");
  const path = getWorkContextPath(configDir);
  ensureDirSecure(dirname(path));

  // All writers lock the same file. Closing the SQLite connection releases the lock.
  using lock = new Database(`${path}.lock`);
  const deadline = performance.now() + 5_000;
  for (;;) {
    try {
      lock.exec("BEGIN IMMEDIATE");
      break;
    } catch (cause) {
      if (!(cause instanceof SQLiteError) || cause.code !== "SQLITE_BUSY" || performance.now() >= deadline) {
        throw cause;
      }
    }
    await Bun.sleep(10);
  }

  const { contexts, stored, raw, pending } = await readWorkContexts(path, { client: options.client, writeKey: key });
  const previous = contexts.get(key);
  const now = options.now ?? Date.now();
  const update = { now, account: options.account, patch: { ...options.patchFor(previous, now) } };
  const merged = await core(options.client).contextMerge<WorkContext>({ workKey: key, previous, ...update });
  if (pending) {
    const history = pending.updates.get(key);
    if (history) history.push(update);
    else pending.updates.set(key, [update]);
  } else {
    stored.set(key, merged);
  }
  const file = {
    version: 1,
    legacyProfilesImported: pending === undefined,
    contexts: { ...raw, ...Object.fromEntries(stored) },
    legacyProfileContexts: pending?.profiles.size ? Array.from(pending.profiles, ([profile, records]) => [profile, [...records]]) : undefined,
    pendingSharedUpdates: pending ? [...pending.updates] : undefined,
  };
  atomicWriteFile(path, `${JSON.stringify(file, null, 2)}\n`, 0o600);
  return merged;
}

export async function getWorkContext(
  configDir: string,
  workKey: string,
  options: { client?: RotationCoreClient } = {},
): Promise<WorkContext | null> {
  const key = workKey.trim();
  if (!key) return null;
  const { contexts } = await readWorkContexts(getWorkContextPath(configDir), { ...options, workKey: key });
  return contexts.get(key) ?? null;
}

/** Context to attach when work moves to another account. */
export function buildHandoffContext(
  configDir: string,
  workKey: string,
  fromAccount: string,
  toAccount: string,
  options: { now?: number; note?: string; client?: RotationCoreClient } = {},
): Promise<WorkContext> {
  return updateWorkContext(configDir, workKey, {
    ...options,
    account: toAccount,
    patchFor: (previous, now) => {
      const note = previous?.lastProgressSummary
        ? options.note
        : [options.note, "기록된 진행 요약 없음"].filter(Boolean).join(" · ");
      return { handoff: { from: fromAccount, to: toAccount, at: now, note } };
    },
  });
}

export async function listWorkContexts(
  configDir: string,
  options: { client?: RotationCoreClient } = {},
): Promise<WorkContext[]> {
  const { contexts } = await readWorkContexts(getWorkContextPath(configDir), options);
  return [...contexts.values()].sort((a, b) => b.updatedAt - a.updatedAt);
}
