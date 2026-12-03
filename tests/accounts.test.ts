import { afterEach, describe, expect, test } from "bun:test";
import { existsSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  ACCOUNTS_FILENAME,
  buildAccountsSnapshot,
  buildHandoffContext,
  COOLDOWN_POLICY,
  classifyFailureSignal,
  createAccount,
  getAccountsBaseDir,
  getAccountsSnapshot,
  getRotationRoster,
  getWorkContext,
  listAccountNames,
  listWorkContexts,
  readAccountsFile,
  recordAccountSuccess,
  recordWorkContext,
  reportAccountFailure,
  resolveActiveAccountName,
  waitForAccountRecovery,
  waitForQuotaOrFail,
  writeAccountsFile,
  type AccountsFile,
  type RotationPolicy,
  WORK_CONTEXT_FILENAME,
} from "../src/accounts.ts";
import { ensureRotationCore, RotationCoreClient } from "../src/rotation-client.ts";

/**
 * Rotation tests. No network, no browser: the Rust core is exercised through its real sidecar
 * protocol, and the clock/sleep are injected so every assertion is deterministic.
 */

const tempDirs: string[] = [];
const clients: RotationCoreClient[] = [];

function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

function coreClient(): RotationCoreClient {
  const client = new RotationCoreClient();
  clients.push(client);
  return client;
}

afterEach(async () => {
  while (clients.length > 0) {
    await clients.pop()!.close();
  }
  while (tempDirs.length > 0) {
    rmSync(tempDirs.pop()!, { recursive: true, force: true });
  }
});

/** Base dir with a registry the test controls, plus account profile directories on disk. */
function makeBase(accounts: string[], file?: Partial<AccountsFile>): string {
  const base = makeTempDir("gemination-rot-");
  for (const name of accounts) {
    if (name === "default") continue;
    createAccount(base, name);
  }
  if (file) {
    const current = readAccountsFile(base);
    writeAccountsFile(base, { ...current, ...file });
  }
  return base;
}

const FIXED_NOW = 1_764_000_000_000;

describe("profile registry", () => {
  test("default account always exists and new accounts become profile directories", () => {
    const base = makeBase(["work"]);
    expect(listAccountNames(base)).toEqual(["default", "work"]);
    expect(existsSync(join(base, "profiles", "work"))).toBe(true);
    // A profile directory is the account: the config file is created, no database.
    expect(existsSync(join(base, "profiles", "work", "config.json"))).toBe(true);
    const file = readAccountsFile(base);
    expect(file.accounts.work).toBeDefined();
    expect(file.order).toContain("work");
  });

  test("invalid and duplicate account names are rejected", () => {
    const base = makeBase([]);
    expect(() => createAccount(base, "../evil")).toThrow();
    expect(() => createAccount(base, "default")).toThrow();
    createAccount(base, "dup");
    expect(() => createAccount(base, "dup")).toThrow();
  });

  test("base dir is derived from a profile dir so rotation is shared across profiles", () => {
    const base = makeBase([]);
    expect(getAccountsBaseDir(base)).toBe(base);
    expect(getAccountsBaseDir(join(base, "profiles", "work"))).toBe(base);
  });

  test("adding an account keeps the already-used default account in the rotation", () => {
    const base = makeBase([]);
    expect(readAccountsFile(base).order).toEqual([]);
    createAccount(base, "second");
    const file = readAccountsFile(base);
    expect(file.order).toEqual(["default", "second"]);
    // A profile directory nobody registered still joins the roster.
    expect(getRotationRoster(base, file)).toEqual(["default", "second"]);
  });

  test("a corrupt registry degrades to defaults instead of throwing", () => {
    const base = makeTempDir("gemination-rot-corrupt-");
    writeFileSync(join(base, ACCOUNTS_FILENAME), "{not json", "utf8");
    const file = readAccountsFile(base);
    expect(file.rotationEnabled).toBe(true);
    expect(file.accounts).toEqual({});
  });
});

describe("selection and cooldown", () => {
  test("sticky: a successful account keeps serving while it is available", async () => {
    const base = makeBase(["a", "b"], { active: "b", order: ["a", "b"] });
    const client = coreClient();
    await recordAccountSuccess(base, "b", FIXED_NOW, client);
    const snapshot = await buildAccountsSnapshot(base, readAccountsFile(base), listAccountNames(base), FIXED_NOW + 1, client);
    expect(snapshot.selected).toBe("b");
    expect(snapshot.selectionReason).toBe("active");
    // A second request minutes later still lands on b: no per-request spread.
    const later = await buildAccountsSnapshot(base, readAccountsFile(base), listAccountNames(base), FIXED_NOW + 300_000, client);
    expect(later.selected).toBe("b");
  });

  test("failure rotates to the next account and records cooldown with backoff source", async () => {
    const base = makeBase(["a", "b"], { active: "a", order: ["a", "b"] });
    const client = coreClient();
    await recordAccountSuccess(base, "a", FIXED_NOW, client);
    const { snapshot, signal } = await reportAccountFailure(
      base,
      "a",
      { text: "You have reached your usage limit for this model" },
      FIXED_NOW + 1_000,
      client,
    );
    expect(signal).toBe("quota_exceeded");
    // The pointer moves off the failed account, so the next request lands on b.
    expect(snapshot.active).toBe("b");
    expect(snapshot.selected).toBe("b");
    expect(snapshot.selectionReason).toBe("active");
    const cooled = snapshot.accounts.find((account) => account.name === "a")!;
    expect(cooled.available).toBe(false);
    expect(cooled.cooldownSource).toBe("backoff");
    expect(cooled.cooldownRemainingMs).toBe(COOLDOWN_POLICY.quota_exceeded.baseMs);
  });

  test("Retry-After wins over the backoff and is recorded as retry-after", async () => {
    const base = makeBase(["a", "b"], { active: "a", order: ["a", "b"] });
    const client = coreClient();
    const { snapshot } = await reportAccountFailure(
      base,
      "a",
      { signal: "rate_limited", retryAfterSeconds: 90 },
      FIXED_NOW,
      client,
    );
    const cooled = snapshot.accounts.find((account) => account.name === "a")!;
    expect(cooled.cooldownSource).toBe("retry-after");
    expect(cooled.cooldownRemainingMs).toBe(90_000);
    expect(snapshot.selected).toBe("b");
  });

  test("backoff doubles per consecutive failure and caps at the policy ceiling", async () => {
    const base = makeBase(["a", "b"], { active: "a", order: ["a", "b"] });
    const client = coreClient();
    let now = FIXED_NOW;
    const delays: number[] = [];
    for (let attempt = 0; attempt < 6; attempt += 1) {
      const { snapshot } = await reportAccountFailure(base, "a", { signal: "quota_exceeded" }, now, client);
      const cooled = snapshot.accounts.find((account) => account.name === "a")!;
      delays.push(cooled.cooldownRemainingMs);
      now = Date.parse(cooled.cooldownUntil!);
    }
    expect(delays[0]).toBe(COOLDOWN_POLICY.quota_exceeded.baseMs);
    expect(delays[1]).toBe(COOLDOWN_POLICY.quota_exceeded.baseMs * 2);
    expect(delays[5]).toBe(COOLDOWN_POLICY.quota_exceeded.capMs);
  });

  test("rotation off keeps the active account even after a failure", async () => {
    const base = makeBase(["a", "b"], { active: "a", order: ["a", "b"], rotationEnabled: false });
    const client = coreClient();
    await recordAccountSuccess(base, "a", FIXED_NOW, client);
    const { snapshot } = await reportAccountFailure(base, "a", { signal: "quota_exceeded" }, FIXED_NOW + 1, client);
    expect(snapshot.active).toBe("a");
    expect(snapshot.selected).toBe("b");
  });

  test("all accounts cooling exposes waiting_for_quota and next_retry_at", async () => {
    const base = makeBase(["a", "b"], { active: "a", order: ["a", "b"] });
    const client = coreClient();
    await reportAccountFailure(base, "a", { signal: "quota_exceeded" }, FIXED_NOW, client);
    const { snapshot } = await reportAccountFailure(base, "b", { signal: "quota_exceeded" }, FIXED_NOW + 1_000, client);
    expect(snapshot.state).toBe("waiting_for_quota");
    expect(snapshot.selected).toBeNull();
    expect(snapshot.nextRetryAt).not.toBeNull();
    // The earliest recovery is a's cooldown (started a second earlier).
    const expected = new Date(FIXED_NOW + COOLDOWN_POLICY.quota_exceeded.baseMs).toISOString();
    expect(snapshot.nextRetryAt).toBe(expected);
  });

  test("login expiry is classified as reauth-required and blocks that account", async () => {
    const base = makeBase(["a", "b"], { active: "a", order: ["a", "b"] });
    const client = coreClient();
    const { signal, snapshot } = await reportAccountFailure(
      base,
      "a",
      { status: 401, text: "Session expired. Please sign in again." },
      FIXED_NOW,
      client,
    );
    expect(signal).toBe("login_expired");
    const cooled = snapshot.accounts.find((account) => account.name === "a")!;
    expect(cooled.requiresReauth).toBe(true);
    expect(cooled.cooldownRemainingMs).toBe(COOLDOWN_POLICY.login_expired.baseMs);
  });

  test("signal classification covers quota, rate limit, captcha, and unknown", async () => {
    const client = coreClient();
    expect(await classifyFailureSignal({ text: "usage limit reached" }, client)).toBe("quota_exceeded");
    expect(await classifyFailureSignal({ status: 429, text: "too many requests" }, client)).toBe("rate_limited");
    expect(await classifyFailureSignal({ text: "unusual traffic from your computer" }, client)).toBe("blocked");
    expect(await classifyFailureSignal({ text: "something odd happened" }, client)).toBe("unknown");
    expect(await classifyFailureSignal({ signal: "quota_exceeded", text: "whatever" }, client)).toBe("quota_exceeded");
  });

  test("status json carries the fields the CLI prints", async () => {
    const base = makeBase(["a", "b"], { active: "a", order: ["a", "b"] });
    const client = coreClient();
    await recordAccountSuccess(base, "a", FIXED_NOW, client);
    await reportAccountFailure(base, "a", { signal: "quota_exceeded" }, FIXED_NOW + 1_000, client);
    const snapshot = await getAccountsSnapshot(base, FIXED_NOW + 2_000);
    expect(snapshot.active).toBe("b");
    expect(snapshot.selected).toBe("b");
    expect(snapshot.rotationEnabled).toBe(true);
    expect(snapshot.policy.pollIntervalMs).toBe(60_000);
    expect(snapshot.policy.pollMaxIntervalMs).toBe(900_000);
    expect(snapshot.policy.waitMaxMs).toBe(600_000);
    const a = snapshot.accounts.find((account) => account.name === "a")!;
    expect(a.lastSuccessAt).not.toBeNull();
    expect(a.lastFailureAt).not.toBeNull();
    expect(a.lastFailureSignal).toBe("quota_exceeded");
    expect(a.cooldownUntil).not.toBeNull();
    // Serializes to plain JSON with no undefined fields.
    expect(JSON.parse(JSON.stringify(snapshot)).accounts).toHaveLength(2);
  });
});

describe("quota recovery polling", () => {
  /** Deterministic clock + sleep recorder: sleep advances virtual time. */
  function fakeClock(start: number) {
    let current = start;
    const sleeps: number[] = [];
    return {
      now: () => current,
      sleep: async (ms: number) => {
        sleeps.push(ms);
        current += ms;
      },
      advance: (ms: number) => {
        current += ms;
      },
      sleeps,
    };
  }

  test("waits through full cooldown, then resumes on the recovered account", async () => {
    const base = makeBase(["a", "b"], { active: "a", order: ["a", "b"] });
    const client = coreClient();
    // Both accounts hit a 1-minute rate limit at t0.
    await reportAccountFailure(base, "a", { signal: "rate_limited", retryAfterSeconds: 60 }, FIXED_NOW, client);
    await reportAccountFailure(base, "b", { signal: "rate_limited", retryAfterSeconds: 90 }, FIXED_NOW, client);
    const before = await getAccountsSnapshot(base, FIXED_NOW + 1);
    expect(before.state).toBe("waiting_for_quota");

    const clock = fakeClock(FIXED_NOW + 1_000);
    const result = await waitForAccountRecovery(base, {
      client,
      now: clock.now,
      sleep: clock.sleep,
      policy: { pollIntervalMs: 60_000, pollMaxIntervalMs: 900_000, waitMaxMs: 600_000 },
    });

    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.account).toBe("a");
    // Cooldown expired by the clock, no success recorded yet: the caller must attempt it.
    expect(result.verified).toBe(false);
    expect(clock.sleeps.length).toBeGreaterThan(0);
    expect(Math.min(...clock.sleeps)).toBeGreaterThan(0);
  });

  test("a success recorded during the wait is honoured and reported as verified", async () => {
    const base = makeBase(["a", "b"], { active: "a", order: ["a", "b"] });
    const client = coreClient();
    await reportAccountFailure(base, "a", { signal: "quota_exceeded" }, FIXED_NOW, client);
    await reportAccountFailure(base, "b", { signal: "quota_exceeded" }, FIXED_NOW, client);

    const clock = fakeClock(FIXED_NOW);
    let recorded = false;
    const result = await waitForAccountRecovery(base, {
      client,
      now: clock.now,
      sleep: async (ms) => {
        await clock.sleep(ms);
        if (!recorded) {
          recorded = true;
          // The browser side succeeded on a after quota reset.
          await recordAccountSuccess(base, "a", clock.now(), client);
        }
      },
      policy: { pollIntervalMs: 60_000, waitMaxMs: 600_000 },
    });

    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.account).toBe("a");
    expect(result.verified).toBe(true);
  });

  test("a probe that never confirms keeps the account out and ends in a retry_after timeout", async () => {
    const base = makeBase(["a"], { active: "a", order: ["a"] });
    const client = coreClient();
    await reportAccountFailure(base, "a", { signal: "quota_exceeded" }, FIXED_NOW, client);

    const clock = fakeClock(FIXED_NOW);
    const result = await waitForQuotaOrFail(base, {
      client,
      now: clock.now,
      sleep: clock.sleep,
      probe: () => false,
      policy: { pollIntervalMs: 60_000, pollMaxIntervalMs: 900_000, waitMaxMs: 600_000 },
    });

    expect(result.ok).toBe(false);
    expect(result.state).toBe("waiting_for_quota");
    expect(result.retryAfter).not.toBeNull();
    expect(result.retryAfterMs).toBeGreaterThan(0);
    expect(result.error).toContain("retry_after=");
    // The wait never exceeded its budget.
    const total = clock.sleeps.reduce((sum, ms) => sum + ms, 0);
    expect(total).toBeLessThanOrEqual(600_000);
  });

  test("wait budget is enforced: a long cooldown returns retry_after instead of hanging", async () => {
    const base = makeBase(["a", "b"], { active: "a", order: ["a", "b"] });
    const client = coreClient();
    // 30-minute quota cooldown, 5-minute wait budget.
    await reportAccountFailure(base, "a", { signal: "quota_exceeded" }, FIXED_NOW, client);
    await reportAccountFailure(base, "b", { signal: "quota_exceeded" }, FIXED_NOW, client);

    const clock = fakeClock(FIXED_NOW);
    const policy: Partial<RotationPolicy> = { pollIntervalMs: 60_000, pollMaxIntervalMs: 900_000, waitMaxMs: 300_000 };
    const result = await waitForQuotaOrFail(base, { client, now: clock.now, sleep: clock.sleep, policy });

    expect(result.ok).toBe(false);
    expect(result.waitedMs).toBeGreaterThan(240_000);
    expect(result.waitedMs).toBeLessThanOrEqual(300_000);
    expect(result.retryAfterMs).toBeGreaterThan(1_000_000);
    expect(result.retryAfter).toBe(new Date(FIXED_NOW + COOLDOWN_POLICY.quota_exceeded.baseMs).toISOString());
  });

  test("poll interval backs off from the configured interval up to the cap", async () => {
    const base = makeBase(["a"], { active: "a", order: ["a"] });
    const client = coreClient();
    await reportAccountFailure(base, "a", { signal: "quota_exceeded" }, FIXED_NOW, client);

    const clock = fakeClock(FIXED_NOW);
    await waitForQuotaOrFail(base, {
      client,
      now: clock.now,
      sleep: clock.sleep,
      probe: () => false,
      policy: { pollIntervalMs: 1_000, pollMaxIntervalMs: 8_000, waitMaxMs: 40_000 },
    });

    // Sleeps are bounded by the interval and by the cooldown boundary, and the interval grows.
    expect(clock.sleeps[0]).toBeLessThanOrEqual(1_000);
    expect(Math.max(...clock.sleeps)).toBeLessThanOrEqual(COOLDOWN_POLICY.quota_exceeded.baseMs);
    const grew = clock.sleeps.some((ms, index) => index > 0 && ms > clock.sleeps[0]!);
    expect(grew).toBe(true);
  });

  test("a base with no profiles still serves the implicit default account", async () => {
    const base = makeTempDir("gemination-rot-empty-");
    const client = coreClient();
    const snapshot = await buildAccountsSnapshot(base, readAccountsFile(base), getRotationRoster(base), FIXED_NOW, client);
    expect(snapshot.state).toBe("ready");
    expect(snapshot.selected).toBe("default");
    const result = await waitForAccountRecovery(base, { client, policy: { waitMaxMs: 1_000 } });
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.account).toBe("default");
  });

  test("resolveActiveAccountName follows the sticky pointer then rotation", async () => {
    const base = makeBase(["a", "b"], { active: "b", order: ["a", "b"] });
    const client = coreClient();
    await recordAccountSuccess(base, "b", FIXED_NOW, client);
    expect(await resolveActiveAccountName(base, FIXED_NOW + 1)).toBe("b");
    await reportAccountFailure(base, "b", { signal: "quota_exceeded" }, FIXED_NOW + 2, client);
    expect(await resolveActiveAccountName(base, FIXED_NOW + 3)).toBe("a");
  });
});

describe("work-scoped context across account switches", () => {
  test("context is stored per work key and survives a handoff to another account", async () => {
    const base = makeBase(["a", "b"], { active: "a", order: ["a", "b"] });
    const client = coreClient();
    await recordWorkContext(
      base,
      "proj-gemination",
      { lastProgressSummary: "rotation core wired", openFiles: ["src/accounts.ts"], threadId: "thread-7" },
      { account: "a", now: FIXED_NOW, client },
    );
    // Account a hits quota; work moves to b with the same context.
    await reportAccountFailure(base, "a", { signal: "quota_exceeded" }, FIXED_NOW + 1_000, client);
    await recordWorkContext(
      base,
      "proj-gemination",
      {
        openFiles: ["src/tools.ts"],
        lastSuccessAt: FIXED_NOW + 2_000,
        handoff: { from: "a", to: "b", at: FIXED_NOW + 2_000 },
      },
      { account: "b", now: FIXED_NOW + 2_000, client },
    );

    const context = await getWorkContext(base, "proj-gemination", { client });
    expect(context).not.toBeNull();
    expect(context!.lastProgressSummary).toBe("rotation core wired");
    expect(context!.openFiles).toEqual(["src/accounts.ts", "src/tools.ts"]);
    expect(context!.threadId).toBe("thread-7");
    expect(context!.lastAccount).toBe("b");
    expect(context!.lastSuccessAt).toBe(FIXED_NOW + 2_000);
    expect(context!.handoffs).toHaveLength(1);
    expect(context!.handoffs[0]).toMatchObject({ from: "a", to: "b" });
  });

  test("a handoff carries the same context to the next account", async () => {
    const base = makeBase(["a", "b"], { active: "a", order: ["a", "b"] });
    const client = coreClient();
    await recordWorkContext(
      base,
      "proj-1",
      { lastProgressSummary: "tests written", openFiles: ["tests/accounts.test.ts"], threadId: "t-1" },
      { account: "a", now: FIXED_NOW, client },
    );
    const handed = await buildHandoffContext(base, "proj-1", "a", "b", { now: FIXED_NOW + 5_000, client });
    expect(handed.lastProgressSummary).toBe("tests written");
    expect(handed.openFiles).toEqual(["tests/accounts.test.ts"]);
    expect(handed.threadId).toBe("t-1");
    expect(handed.lastAccount).toBe("b");
    expect(handed.handoffs.at(-1)).toMatchObject({ from: "a", to: "b", at: FIXED_NOW + 5_000 });
  });

  test("a handoff with no recorded summary says so instead of implying context was captured", async () => {
    const base = makeBase(["a", "b"], { active: "a", order: ["a", "b"] });
    const client = coreClient();
    const handed = await buildHandoffContext(base, "fresh-work", "a", "b", { now: FIXED_NOW, client });
    expect(handed.lastProgressSummary).toBe("");
    expect(handed.handoffs[0]?.note).toContain("기록된 진행 요약 없음");
  });

  test.each([
    { scenario: "without a prior read", readFirst: false },
    { scenario: "after reading the context", readFirst: true },
  ])("first write after restart preserves the handoff history $scenario", async ({ readFirst }) => {
    const base = makeBase(["a", "b"]);
    const client = coreClient();
    const handoff = { from: "a", to: "b", at: FIXED_NOW, note: "resume review" };
    await recordWorkContext(base, "work-1", {
      lastProgressSummary: "half done",
      openFiles: ["review.ts"],
      threadId: "review-thread",
      lastSuccessAt: FIXED_NOW,
      handoff,
    }, { account: "b", now: FIXED_NOW, client });
    await client.close();

    const fresh = coreClient();
    if (readFirst) {
      expect(await getWorkContext(base, "work-1", { client: fresh })).toMatchObject({ handoffs: [handoff] });
    }
    const nextHandoff = { from: "b", to: "a", at: FIXED_NOW + 1_000 };
    await recordWorkContext(base, "work-1", {
      openFiles: ["review.test.ts"],
      handoff: nextHandoff,
    }, { account: "a", now: nextHandoff.at, client: fresh });

    const listed = await listWorkContexts(base, { client: fresh });
    expect(listed).toEqual([{
      workKey: "work-1",
      lastProgressSummary: "half done",
      openFiles: ["review.ts", "review.test.ts"],
      threadId: "review-thread",
      updatedAt: nextHandoff.at,
      lastSuccessAt: FIXED_NOW,
      lastAccount: "a",
      handoffs: [handoff, nextHandoff],
    }]);
  });

  test("imports saved profile work into the shared context with recent progress and unique history", async () => {
    const base = makeBase(["a", "b", "c"]);
    const profile = join(base, "profiles", "a");
    const destination = join(base, "profiles", "b");
    const olderHandoff = { from: "default", to: "a", at: FIXED_NOW - 1 };
    const old = {
      workKey: "resume", updatedAt: FIXED_NOW, lastSuccessAt: FIXED_NOW, lastAccount: "a",
      lastProgressSummary: "old progress", openFiles: ["legacy.ts", "common.ts"], threadId: "original-thread", handoffs: [olderHandoff],
    };
    const recent = {
      ...old, updatedAt: FIXED_NOW + 2, lastSuccessAt: 0, lastAccount: "b",
      lastProgressSummary: "newer progress", openFiles: ["common.ts", "shared.ts"], threadId: "",
    };
    const legacyPath = join(profile, WORK_CONTEXT_FILENAME);
    const legacyBytes = JSON.stringify({ version: 1, contexts: { resume: old, ["__proto__"]: { ...old, workKey: "__proto__" } } });
    writeFileSync(legacyPath, legacyBytes);
    const intermediate = { ...old, updatedAt: FIXED_NOW + 1, openFiles: ["middle.ts"], threadId: "mid-thread" };
    writeFileSync(join(base, "profiles", "c", WORK_CONTEXT_FILENAME), JSON.stringify({ version: 1, contexts: { resume: intermediate } }));
    writeFileSync(join(base, WORK_CONTEXT_FILENAME), JSON.stringify({ version: 1, contexts: { resume: recent } }));

    // A linked profile from a different accounts base must never be imported.
    const foreign = join(makeBase(["foreign"]), "profiles", "foreign");
    writeFileSync(join(foreign, WORK_CONTEXT_FILENAME), JSON.stringify({ version: 1, contexts: { foreign: { ...old, workKey: "foreign" } } }));
    symlinkSync(foreign, join(base, "profiles", "foreign"), "junction");

    const before = await listWorkContexts(destination);
    const combined = {
      ...recent, lastSuccessAt: FIXED_NOW, openFiles: ["legacy.ts", "common.ts", "middle.ts", "shared.ts"], threadId: "mid-thread",
    };
    expect(before).toEqual([combined, { ...old, workKey: "__proto__" }]);

    const client = coreClient();
    const now = FIXED_NOW + 3;
    await buildHandoffContext(base, "resume", "a", "b", { now, client });
    await client.close();
    expect(readFileSync(legacyPath, "utf8")).toBe(legacyBytes);
    rmSync(legacyPath);

    expect(await getWorkContext(destination, "resume", { client: coreClient() })).toEqual({
      ...combined, updatedAt: now, handoffs: [olderHandoff, { from: "a", to: "b", at: now }],
    });
    expect(await getWorkContext(base, "__proto__")).toEqual({ ...old, workKey: "__proto__" });
  });

  test.each(["malformed file", "malformed record"])("recovers legacy work after a %s and an unrelated shared write", async (damage) => {
    const base = makeBase(["a", "b"]);
    const client = coreClient();
    const healthyPath = join(base, "profiles", "a", WORK_CONTEXT_FILENAME);
    const damagedPath = join(base, "profiles", "b", WORK_CONTEXT_FILENAME);
    const older = { workKey: "resume", updatedAt: FIXED_NOW, openFiles: ["shared.ts"] };
    const handoff = { from: "a", to: "b", at: FIXED_NOW + 1 };
    const healthy = {
      ...older, updatedAt: handoff.at, lastProgressSummary: "profile a", openFiles: ["a.ts"], handoffs: [handoff],
    };
    const repaired = { ...healthy, lastProgressSummary: "profile b", openFiles: ["a.ts", "b.ts"] };
    const sibling = { workKey: "ready", threadId: "saved-thread" };
    const damaged = damage === "malformed file" ? "{" : JSON.stringify({
      contexts: { resume: { ...repaired, updatedAt: "invalid" }, ready: sibling },
    });
    writeFileSync(join(base, WORK_CONTEXT_FILENAME), JSON.stringify({ contexts: { resume: older } }));
    const active = { workKey: "active", lastSuccessAt: FIXED_NOW };
    writeFileSync(healthyPath, JSON.stringify({ contexts: { resume: healthy, active } }));
    writeFileSync(damagedPath, damaged);

    const opts = { now: FIXED_NOW + 2, client };
    await recordWorkContext(base, "independent", { openFiles: ["new.ts"] }, opts);
    expect(readFileSync(damagedPath, "utf8")).toBe(damaged);
    expect(await getWorkContext(base, "resume")).toMatchObject({
      lastProgressSummary: "profile a", openFiles: ["shared.ts", "a.ts"], handoffs: [handoff],
    });
    await recordWorkContext(base, "active", { lastSuccessAt: 0, threadId: "shared-thread" }, { ...opts, account: "a" });
    await recordWorkContext(base, "active", { openFiles: ["continuation.ts"] }, { ...opts, now: opts.now + 1 });
    expect((await getWorkContext(base, "active", { client }))?.lastSuccessAt).toBe(0);
    rmSync(healthyPath);
    const recovered = { workKey: "recovered", threadId: "repaired-thread" };
    const repairedActive = {
      ...active, updatedAt: handoff.at, lastSuccessAt: handoff.at, lastAccount: "b",
      lastProgressSummary: "recovered progress", threadId: "profile-thread",
    };
    writeFileSync(damagedPath, JSON.stringify({ contexts: { resume: repaired, recovered, active: repairedActive } }));

    expect(await getWorkContext(base, "recovered")).toMatchObject(recovered);
    expect(await getWorkContext(base, "resume")).toMatchObject({
      lastProgressSummary: "profile b", openFiles: ["shared.ts", "a.ts", "b.ts"], handoffs: [handoff],
    });
    expect(await getWorkContext(base, "active", { client })).toMatchObject({
      updatedAt: opts.now + 1, lastSuccessAt: 0, lastAccount: "a", threadId: "shared-thread",
      lastProgressSummary: "recovered progress", openFiles: ["continuation.ts"],
    });
    if (damage === "malformed record") expect(await getWorkContext(base, "ready")).toMatchObject(sibling);

    await recordWorkContext(base, "independent", { openFiles: ["later.ts"] }, opts);
    writeFileSync(damagedPath, JSON.stringify({ contexts: { late: { workKey: "late" } } }));
    expect(await getWorkContext(base, "recovered")).toMatchObject(recovered);
    expect(await getWorkContext(base, "late")).toBeNull();
  });

  test("a same-key file update preserves the newer summary when a legacy profile is repaired", async () => {
    const base = makeBase(["a", "b"]);
    const client = coreClient();
    const olderPath = join(base, "profiles", "a", WORK_CONTEXT_FILENAME);
    const newerPath = join(base, "profiles", "b", WORK_CONTEXT_FILENAME);
    const retainedFiles = Array.from({ length: 62 }, (_, i) => `keep-${i}.ts`);
    const oldestHandoff = { from: "default", to: "a", at: FIXED_NOW - 200 };
    const earlyHandoff = { from: "a", to: "b", at: FIXED_NOW - 100 };
    const middleHandoff = { from: "b", to: "a", at: FIXED_NOW - 99 };
    const laterHandoffs = Array.from({ length: 30 }, (_, i) => ({ from: "a", to: "b", at: FIXED_NOW - 98 + i }));
    const older = {
      workKey: "resume", updatedAt: FIXED_NOW, lastSuccessAt: FIXED_NOW, lastAccount: "a",
      lastProgressSummary: "older progress", threadId: "older-thread", openFiles: ["oldest.ts", ...retainedFiles],
      handoffs: [oldestHandoff, earlyHandoff, ...laterHandoffs],
    };
    const newer = {
      ...older, updatedAt: FIXED_NOW + 1, lastSuccessAt: FIXED_NOW + 1, lastAccount: "b",
      lastProgressSummary: "newer progress", threadId: "newer-thread", openFiles: ["keep-0.ts", "newer.ts"],
      handoffs: [middleHandoff, earlyHandoff],
    };
    writeFileSync(olderPath, JSON.stringify({ contexts: { resume: older } }));
    writeFileSync(newerPath, JSON.stringify({ contexts: { resume: { ...newer, updatedAt: "invalid" } } }));

    const now = FIXED_NOW + 2;
    const provisional = await recordWorkContext(base, "resume", { openFiles: ["shared.ts"] }, { now, client });
    expect(provisional.lastProgressSummary).toBe("older progress");
    rmSync(olderPath);
    writeFileSync(newerPath, JSON.stringify({ contexts: { resume: newer } }));

    const expected = {
      ...newer, updatedAt: now, openFiles: [...retainedFiles, "newer.ts", "shared.ts"],
      handoffs: [earlyHandoff, middleHandoff, ...laterHandoffs],
    };
    expect(await getWorkContext(base, "resume", { client })).toEqual(expected);
    await recordWorkContext(base, "unrelated", { openFiles: ["separate.ts"] }, { now: now + 1, client });
    rmSync(newerPath);
    expect(await getWorkContext(base, "resume", { client })).toEqual(expected);
  });

  test("an existing legacy import tombstone keeps a consumed profile record out of the shared context", async () => {
    const base = makeBase(["a"]);
    const shared = { workKey: "resume", updatedAt: FIXED_NOW, lastProgressSummary: "shared progress" };
    writeFileSync(join(base, WORK_CONTEXT_FILENAME), JSON.stringify({
      contexts: { resume: shared }, legacyProfileContexts: [["a", [["resume", null]]]],
    }));
    const consumed = { ...shared, updatedAt: FIXED_NOW + 1, lastProgressSummary: "already imported", openFiles: ["old.ts"] };
    writeFileSync(join(base, "profiles", "a", WORK_CONTEXT_FILENAME), JSON.stringify({ contexts: { resume: consumed } }));

    expect(await getWorkContext(base, "resume")).toMatchObject({ ...shared, openFiles: [] });
  });

  test("an unrelated write preserves cached profile history when one entry is malformed", async () => {
    const base = makeBase([]);
    const path = join(base, WORK_CONTEXT_FILENAME);
    const cached = {
      workKey: "resume", updatedAt: FIXED_NOW, lastProgressSummary: "cached progress",
      openFiles: ["cached.ts"], threadId: "cached-thread",
      handoffs: [{ from: "default", to: "a", at: FIXED_NOW }],
    };
    const damaged = { workKey: "later", updatedAt: "invalid timestamp", openFiles: ["later.ts"] };
    const bytes = Buffer.from(`${JSON.stringify({
      version: 1,
      legacyProfilesImported: false,
      contexts: {},
      legacyProfileContexts: [
        ["a", [[cached.workKey, cached]]],
        ["b", [[damaged.workKey, damaged]]],
      ],
    }, null, 2)}\n`);
    writeFileSync(path, bytes);

    const patch = { openFiles: ["new.ts"] };
    const options = { now: FIXED_NOW + 2, client: coreClient() };
    const [attempt] = await Promise.allSettled([recordWorkContext(base, "unrelated", patch, options)]);
    const persisted = readFileSync(path);
    expect(persisted).toEqual(bytes);
    expect(attempt).toMatchObject({ status: "rejected", reason: { name: "InvalidWorkContextFileError", path } });

    const repairedAt = FIXED_NOW + 1;
    writeFileSync(path, persisted.toString("utf8").replace(JSON.stringify(damaged.updatedAt), String(repairedAt)));
    await recordWorkContext(base, "unrelated", patch, options);
    expect(await listWorkContexts(base, { client: options.client })).toMatchObject([
      { workKey: "unrelated", ...patch },
      { ...damaged, updatedAt: repairedAt },
      cached,
    ]);
  });

  test.each(["mismatched tuple key", "duplicate profile", "duplicate work key"] as const)("preserves cached work history with a %s", async (damage) => {
    const base = makeBase([]);
    const path = join(base, WORK_CONTEXT_FILENAME);
    const cached = {
      workKey: "resume", updatedAt: FIXED_NOW, threadId: "saved-thread", openFiles: ["cached.ts"],
      handoffs: [{ from: "default", to: "a", at: FIXED_NOW }],
    };
    const newer = { workKey: "resume", updatedAt: FIXED_NOW + 1, openFiles: ["later.ts"] };
    const shared = { version: 1, legacyProfilesImported: false, contexts: {} };
    const olderProfile = ["a", [["resume", cached]]] as const;
    const newerProfile = ["b", [["resume", newer]]] as const;
    const damaged = {
      "mismatched tuple key": [olderProfile, ["b", [["resume", { ...newer, workKey: "different-key" }]]]],
      "duplicate profile": [olderProfile, newerProfile, ["a", [["resume", null]]]],
      "duplicate work key": [["a", [["resume", cached], ["resume", null]]], newerProfile],
    }[damage];
    const writeCache = (profiles: unknown) => {
      const bytes = Buffer.from(`${JSON.stringify({
        ...shared, legacyProfileContexts: profiles,
      }, null, 2)}\n`);
      writeFileSync(path, bytes);
      return bytes;
    };
    const before = writeCache(damaged);
    const client = coreClient();
    const options = { now: FIXED_NOW + 2, client };
    const patch = { openFiles: ["new.ts"] };

    const [attempt] = await Promise.allSettled([recordWorkContext(base, "unrelated", patch, options)]);
    expect({ file: readFileSync(path), attempt }).toMatchObject({
      file: before, attempt: { status: "rejected", reason: { name: "InvalidWorkContextFileError", path } },
    });

    writeCache([olderProfile, newerProfile]);
    await recordWorkContext(base, "unrelated", patch, options);
    expect(await listWorkContexts(base, { client })).toMatchObject([
      { workKey: "unrelated", ...patch },
      { ...cached, ...newer, openFiles: ["cached.ts", "later.ts"] },
    ]);
  });

  test("unrelated writes preserve a repairable shared record through and after migration", async () => {
    const base = makeBase(["a"]);
    const client = coreClient();
    const sharedPath = join(base, WORK_CONTEXT_FILENAME);
    const legacyPath = join(base, "profiles", "a", WORK_CONTEXT_FILENAME);
    const stable = { workKey: "stable", updatedAt: FIXED_NOW, lastProgressSummary: "unchanged", openFiles: ["stable.ts"] };
    const recoverable = { workKey: "recoverable", updatedAt: "invalid", lastProgressSummary: "saved", openFiles: ["saved.ts"] };
    const imported = { workKey: "imported", updatedAt: FIXED_NOW, lastProgressSummary: "imported" };
    writeFileSync(sharedPath, JSON.stringify({ contexts: { stable, recoverable } }));
    writeFileSync(legacyPath, JSON.stringify({ contexts: { imported } }));

    await recordWorkContext(base, "first", { openFiles: ["first.ts"] }, { now: FIXED_NOW + 1, client });
    writeFileSync(legacyPath, JSON.stringify({ contexts: { late: { workKey: "late" } } }));
    await recordWorkContext(base, "second", { threadId: "new-thread" }, { now: FIXED_NOW + 2, client });

    const saved: { contexts: { recoverable: { updatedAt: number | string } } } = JSON.parse(readFileSync(sharedPath, "utf8"));
    expect(saved.contexts.recoverable).toEqual(recoverable);
    expect(await getWorkContext(base, "recoverable", { client })).toBeNull();
    saved.contexts.recoverable.updatedAt = FIXED_NOW;
    writeFileSync(sharedPath, JSON.stringify(saved));

    expect(await getWorkContext(base, "recoverable", { client })).toMatchObject({ ...recoverable, updatedAt: FIXED_NOW });
    expect(await getWorkContext(base, "stable", { client })).toMatchObject(stable);
    expect(await getWorkContext(base, "imported", { client })).toMatchObject(imported);
    expect((await listWorkContexts(base, { client })).map(({ workKey }) => workKey).sort()).toEqual([
      "first", "imported", "recoverable", "second", "stable",
    ]);
  });

  test("a partial update to a malformed shared record preserves the file until repair", async () => {
    const base = makeBase([]);
    const path = join(base, WORK_CONTEXT_FILENAME);
    const saved = {
      workKey: "resume", updatedAt: FIXED_NOW, lastSuccessAt: FIXED_NOW - 1, lastAccount: "b",
      lastProgressSummary: "saved progress", openFiles: ["saved.ts"], threadId: "saved-thread",
      handoffs: [{ from: "a", to: "b", at: FIXED_NOW - 2, note: "saved handoff" }],
    };
    const shared = { version: 1, legacyProfilesImported: true, contexts: { resume: saved } };
    const bytes = Buffer.from(`${JSON.stringify({
      ...shared, contexts: { resume: { ...saved, updatedAt: "invalid" } },
    }, null, 2)}\n`);
    writeFileSync(path, bytes);

    const patch = { openFiles: ["next.ts"] };
    const options = { now: FIXED_NOW + 1, client: coreClient() };
    await expect(recordWorkContext(base, "resume", patch, options)).rejects.toThrow(WORK_CONTEXT_FILENAME);
    expect(readFileSync(path)).toEqual(bytes);

    writeFileSync(path, JSON.stringify(shared));
    await recordWorkContext(base, "resume", patch, options);
    expect(await getWorkContext(base, "resume", { client: options.client })).toEqual({
      ...saved, updatedAt: options.now, openFiles: ["saved.ts", "next.ts"],
    });
  });

  test("an unrelated write preserves both a malformed shared record and the legacy context for its key", async () => {
    const base = makeBase(["a"]);
    const client = coreClient();
    const sharedPath = join(base, WORK_CONTEXT_FILENAME);
    const legacyPath = join(base, "profiles", "a", WORK_CONTEXT_FILENAME);
    const legacy = { workKey: "resume", updatedAt: FIXED_NOW, openFiles: ["legacy.ts"] };
    const recoverable = { workKey: "resume", updatedAt: "invalid", openFiles: ["shared.ts"], threadId: "shared-thread" };
    writeFileSync(legacyPath, JSON.stringify({ contexts: { resume: legacy } }));
    writeFileSync(sharedPath, JSON.stringify({ contexts: { resume: recoverable } }));

    await recordWorkContext(base, "unrelated", { threadId: "other-thread" }, { now: FIXED_NOW + 2, client });
    rmSync(legacyPath);
    expect(await getWorkContext(base, "resume", { client })).toMatchObject({ ...legacy, threadId: "" });
    const saved: { contexts: { resume: { updatedAt: number | string } } } = JSON.parse(readFileSync(sharedPath, "utf8"));
    expect(saved.contexts.resume).toEqual(recoverable);
    saved.contexts.resume.updatedAt = FIXED_NOW + 1;
    writeFileSync(sharedPath, JSON.stringify(saved));

    expect(await getWorkContext(base, "resume", { client })).toMatchObject({
      ...recoverable, updatedAt: FIXED_NOW + 1, openFiles: ["legacy.ts", "shared.ts"],
    });
  });

  test.each([
    { damage: "invalid JSON", bytes: "{" },
    { damage: "an invalid contexts map", bytes: '{"version":1,"contexts":[]}' },
  ])("a write keeps the original shared file when it has $damage", async ({ bytes }) => {
    const base = makeBase([]);
    const client = coreClient();
    const path = join(base, WORK_CONTEXT_FILENAME);
    writeFileSync(path, bytes);

    await expect(recordWorkContext(base, "unrelated", { openFiles: ["new.ts"] }, { now: FIXED_NOW, client }))
      .rejects.toThrow(WORK_CONTEXT_FILENAME);
    expect(readFileSync(path, "utf8")).toBe(bytes);
  });

  test("concurrent processes preserve independent work keys and merge updates to the same key", async () => {
    const base = makeBase([]);
    const binary = ensureRotationCore();
    const accountsUrl = new URL("../src/accounts.ts", import.meta.url).href;
    const clientUrl = new URL("../src/rotation-client.ts", import.meta.url).href;
    const writer = `
      import { recordWorkContext } from ${JSON.stringify(accountsUrl)};
      import { closeRotationCore } from ${JSON.stringify(clientUrl)};
      const [, base, key] = process.argv;
      const patch = { openFiles: [key + ".ts"] };
      process.send("ready");
      await Bun.stdin.text();
      try {
        await Promise.all([
          recordWorkContext(base, key, patch, { now: ${FIXED_NOW} }),
          recordWorkContext(base, "shared", patch, { now: ${FIXED_NOW} }),
        ]);
      } finally {
        await closeRotationCore();
      }
    `;

    const workers = ["alpha", "beta"].map((workKey) => {
      const ready = Promise.withResolvers<boolean>();
      const child = Bun.spawn([process.execPath, "--no-env-file", "--eval", writer, base, workKey], {
        env: { GEMINATION_ROTATION_CORE: binary },
        stdin: "pipe",
        stdout: "ignore",
        stderr: "inherit",
        timeout: 4_000,
        ipc: (message) => {
          if (message === "ready") ready.resolve(true);
        },
      });
      return { child, ready: Promise.race([ready.promise, child.exited.then(() => false)]) };
    });

    try {
      // Release both writers after they have loaded the application in separate processes.
      expect(await Promise.all(workers.map(({ ready }) => ready))).toEqual([true, true]);
      for (const { child } of workers) child.stdin.end();
      expect(await Promise.all(workers.map(({ child }) => child.exited))).toEqual([0, 0]);
    } finally {
      for (const { child } of workers) child.kill();
      await Promise.all(workers.map(({ child }) => child.exited));
    }

    const listed = await listWorkContexts(base, { client: coreClient() });
    expect(Object.fromEntries(listed.map((item) => [item.workKey, [...item.openFiles].sort()]))).toEqual({
      alpha: ["alpha.ts"],
      beta: ["beta.ts"],
      shared: ["alpha.ts", "beta.ts"],
    });
  });

  test("work keys are isolated by accounts base when the sidecar is shared", async () => {
    const first = makeBase([]);
    const second = makeBase([]);
    const client = coreClient();
    await recordWorkContext(first, "work-1", { openFiles: ["first.ts"] }, { now: FIXED_NOW, client });
    await recordWorkContext(first, "work-2", { openFiles: ["extra.ts"] }, { now: FIXED_NOW, client });
    await recordWorkContext(second, "work-1", { openFiles: ["second.ts"] }, { now: FIXED_NOW, client });

    expect((await getWorkContext(first, "work-1", { client }))?.openFiles).toEqual(["first.ts"]);
    expect((await getWorkContext(second, "work-1", { client }))?.openFiles).toEqual(["second.ts"]);
    const listed = await listWorkContexts(second, { client });
    expect(listed.map((item) => item.workKey)).toEqual(["work-1"]);
  });

  test("missing work key returns null and list is empty", async () => {
    const base = makeBase([]);
    const client = coreClient();
    expect(await getWorkContext(base, "nope", { client })).toBeNull();
    expect(await listWorkContexts(base, { client })).toEqual([]);
  });
});
