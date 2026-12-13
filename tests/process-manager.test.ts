import { afterEach, describe, expect, test } from "bun:test";
import { ProcessManager } from "../src/process-manager.ts";

const CWD = process.cwd();

describe("ProcessManager.wait", () => {
  let pm: ProcessManager;

  afterEach(() => {
    pm?.stopAll();
  });

  test("resolves early when a ~150ms command exits (<2.5s vs 10s timeout) with full output and zero listener leak", async () => {
    pm = new ProcessManager();
    const started = pm.start('sleep 0.15 && echo "done-fast"', CWD);

    const t0 = performance.now();
    const res = await pm.wait(started.id, { timeoutMs: 10_000 });
    const elapsedMs = performance.now() - t0;

    expect(res.waitReason).toBe("exited");
    expect(res.matchedPattern).toBeUndefined();
    expect(res.info.status).toBe("exited");
    expect(res.info.exitCode).toBe(0);
    expect(res.stdoutChunk).toContain("done-fast");
    expect(res.nextStdoutOffset).toBeGreaterThan(0);
    expect(elapsedMs).toBeLessThan(2_500);
    expect(pm.getListenerCount(started.id)).toBe(0);
  });

  test("resolves immediately on untilPattern match while process is still running", async () => {
    pm = new ProcessManager();
    const started = pm.start(
      'echo "booting"; sleep 0.1; echo "READY port=4000"; sleep 30',
      CWD,
    );

    const t0 = performance.now();
    const res = await pm.wait(started.id, {
      timeoutMs: 10_000,
      untilPattern: "READY port=\\d+",
    });
    const elapsedMs = performance.now() - t0;

    expect(res.waitReason).toBe("pattern_matched");
    expect(res.matchedPattern).toBe("READY port=\\d+");
    expect(res.info.status).toBe("running");
    expect(res.stdoutChunk).toContain("READY port=4000");
    expect(elapsedMs).toBeLessThan(3_000);
    expect(pm.getListenerCount(started.id)).toBe(0);
  });

  test("matches untilPattern on stderr while process is still running", async () => {
    pm = new ProcessManager();
    const started = pm.start('sleep 0.08; echo "STDERR_READY" >&2; sleep 30', CWD);

    const res = await pm.wait(started.id, {
      timeoutMs: 5_000,
      untilPattern: "STDERR_READY",
    });

    expect(res.waitReason).toBe("pattern_matched");
    expect(res.matchedPattern).toBe("STDERR_READY");
    expect(res.stderrChunk).toContain("STDERR_READY");
    expect(res.info.status).toBe("running");
    expect(pm.getListenerCount(started.id)).toBe(0);
  });

  test("matches already-buffered output from stdoutOffset and respects incremental offsets", async () => {
    pm = new ProcessManager();
    const started = pm.start('echo "ALPHA"; sleep 30', CWD);

    const first = await pm.wait(started.id, {
      timeoutMs: 5_000,
      untilPattern: "ALPHA",
    });
    expect(first.waitReason).toBe("pattern_matched");
    expect(first.stdoutChunk).toContain("ALPHA");

    // Re-checking from offset 0 should match already-buffered output immediately.
    const t0 = performance.now();
    const buffered = await pm.wait(started.id, {
      timeoutMs: 5_000,
      untilPattern: "ALPHA",
      stdoutOffset: 0,
    });
    const bufferedMs = performance.now() - t0;
    expect(buffered.waitReason).toBe("pattern_matched");
    expect(buffered.matchedPattern).toBe("ALPHA");
    expect(bufferedMs).toBeLessThan(100);
    expect(pm.getListenerCount(started.id)).toBe(0);

    // Waiting from nextStdoutOffset should NOT re-match old "ALPHA" and should time out.
    const afterOffset = await pm.wait(started.id, {
      timeoutMs: 500,
      untilPattern: "ALPHA",
      stdoutOffset: first.nextStdoutOffset,
    });
    expect(afterOffset.waitReason).toBe("timeout");
    expect(afterOffset.matchedPattern).toBeUndefined();
    expect(pm.getListenerCount(started.id)).toBe(0);
  });

  test("returns exited immediately when called on an already-exited process", async () => {
    pm = new ProcessManager();
    const started = pm.start('echo "quick"', CWD);

    const first = await pm.wait(started.id, { timeoutMs: 5_000 });
    expect(first.waitReason).toBe("exited");

    const t0 = performance.now();
    const second = await pm.wait(started.id, { timeoutMs: 5_000 });
    const elapsedMs = performance.now() - t0;

    expect(second.waitReason).toBe("exited");
    expect(second.info.status).toBe("exited");
    expect(second.stdoutChunk).toContain("quick");
    expect(elapsedMs).toBeLessThan(100);
    expect(pm.getListenerCount(started.id)).toBe(0);
  });

  test("clamps timeoutMs below 500ms to 500ms and resolves with timeout without leaking listeners", async () => {
    pm = new ProcessManager();
    const started = pm.start("sleep 30", CWD);

    const t0 = performance.now();
    const res = await pm.wait(started.id, { timeoutMs: 100 });
    const elapsedMs = performance.now() - t0;

    expect(res.waitReason).toBe("timeout");
    expect(res.matchedPattern).toBeUndefined();
    expect(res.info.status).toBe("running");
    expect(elapsedMs).toBeGreaterThanOrEqual(450);
    expect(elapsedMs).toBeLessThan(2_500);
    expect(pm.getListenerCount(started.id)).toBe(0);
  });

  test("validates untilPattern upfront (invalid regex, empty, >512 chars) without leaking listeners", async () => {
    pm = new ProcessManager();
    const started = pm.start("sleep 30", CWD);

    await expect(
      pm.wait(started.id, { untilPattern: "[unclosed" }),
    ).rejects.toThrow(/Invalid untilPattern regex/);

    await expect(
      pm.wait(started.id, { untilPattern: "" }),
    ).rejects.toThrow(/must not be empty/);

    await expect(
      pm.wait(started.id, { untilPattern: "a".repeat(513) }),
    ).rejects.toThrow(/exceeds maximum of 512/);

    await expect(
      pm.wait(started.id, { untilPattern: "(a+)+$" }),
    ).rejects.toThrow(/nested repetition quantifiers/);

    await expect(
      pm.wait(started.id, { untilPattern: "(a)\\1" }),
    ).rejects.toThrow(/backreferences/);

    expect(pm.getListenerCount(started.id)).toBe(0);
  });

  test("throws a clear error for an unknown process id", async () => {
    pm = new ProcessManager();
    await expect(pm.wait("proc_nonexistent")).rejects.toThrow(
      "Unknown process id: proc_nonexistent",
    );
  });

  test("cleans up all listeners across concurrent waiters", async () => {
    pm = new ProcessManager();
    const started = pm.start('sleep 0.1; echo "PING"; sleep 30', CWD);

    const p1 = pm.wait(started.id, { timeoutMs: 5_000, untilPattern: "PING" });
    const p2 = pm.wait(started.id, { timeoutMs: 500, untilPattern: "NEVER_SEEN" });

    expect(pm.getListenerCount(started.id)).toBe(2);

    const [r1, r2] = await Promise.all([p1, p2]);
    expect(r1.waitReason).toBe("pattern_matched");
    expect(r2.waitReason).toBe("timeout");
    expect(pm.getListenerCount(started.id)).toBe(0);
  });
});
