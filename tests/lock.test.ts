import { afterEach, describe, expect, test } from "bun:test";
import { existsSync, mkdtempSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  acquireInstanceLock,
  LOCK_FILENAME,
  STALE_LOCK_TMP_MIN_AGE_MS,
  sweepStaleLockTempFiles,
} from "../src/lock.ts";

const tempDirs: string[] = [];

function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

function setFileAgeMs(filePath: string, ageMs: number, nowMs = Date.now()): void {
  const mtimeSec = (nowMs - ageMs) / 1000;
  utimesSync(filePath, mtimeSec, mtimeSec);
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) rmSync(dir, { recursive: true, force: true });
  }
});

describe("lock startup hygiene", () => {
  test("sweeps dead-PID gemination.lock.tmp-* older than 60s on acquireInstanceLock startup", () => {
    const cfgDir = makeTempDir("gemination-lock-sweep-");
    const deadPid = 999999;
    const staleDeadTmp = join(cfgDir, `${LOCK_FILENAME}.tmp-${deadPid}-stale-uuid`);
    const freshDeadTmp = join(cfgDir, `${LOCK_FILENAME}.tmp-${deadPid}-fresh-uuid`);
    const unrelatedTmp = join(cfgDir, `config.json.tmp-${deadPid}-uuid`);

    writeFileSync(staleDeadTmp, "stale", "utf8");
    writeFileSync(freshDeadTmp, "fresh", "utf8");
    writeFileSync(unrelatedTmp, "unrelated", "utf8");

    setFileAgeMs(staleDeadTmp, STALE_LOCK_TMP_MIN_AGE_MS + 10_000);
    setFileAgeMs(freshDeadTmp, 5_000);
    setFileAgeMs(unrelatedTmp, STALE_LOCK_TMP_MIN_AGE_MS + 10_000);

    const handle = acquireInstanceLock(cfgDir, { port: 3847, tunnelMode: "none" });
    try {
      expect(existsSync(staleDeadTmp)).toBe(false);
      expect(existsSync(freshDeadTmp)).toBe(true);
      expect(existsSync(unrelatedTmp)).toBe(true);
      expect(existsSync(join(cfgDir, LOCK_FILENAME))).toBe(true);
    } finally {
      handle.release();
    }
  });

  test("preserves live-PID gemination.lock.tmp-* even when older than 60s", () => {
    const cfgDir = makeTempDir("gemination-lock-live-");
    const liveTmp = join(cfgDir, `${LOCK_FILENAME}.tmp-${process.pid}-live-uuid`);
    writeFileSync(liveTmp, "live", "utf8");
    setFileAgeMs(liveTmp, STALE_LOCK_TMP_MIN_AGE_MS + 60_000);

    const handle = acquireInstanceLock(cfgDir, { port: 3847, tunnelMode: "none" });
    try {
      expect(existsSync(liveTmp)).toBe(true);
    } finally {
      handle.release();
    }
  });

  test("sweepStaleLockTempFiles honors injectable clock and liveness check", () => {
    const cfgDir = makeTempDir("gemination-lock-inject-");
    const nowMs = Date.parse("2026-12-25T12:00:00.000Z");
    const deadOld = join(cfgDir, `${LOCK_FILENAME}.tmp-424242-old`);
    const deadRecent = join(cfgDir, `${LOCK_FILENAME}.tmp-424242-recent`);
    const aliveOld = join(cfgDir, `${LOCK_FILENAME}.tmp-12345-alive`);

    writeFileSync(deadOld, "a", "utf8");
    writeFileSync(deadRecent, "b", "utf8");
    writeFileSync(aliveOld, "c", "utf8");

    setFileAgeMs(deadOld, 61_000, nowMs);
    setFileAgeMs(deadRecent, 30_000, nowMs);
    setFileAgeMs(aliveOld, 120_000, nowMs);

    const removed = sweepStaleLockTempFiles(cfgDir, {
      now: () => nowMs,
      minAgeMs: 60_000,
      isPidAlive: (pid) => pid === 12345,
    });

    expect(removed).toEqual([`${LOCK_FILENAME}.tmp-424242-old`]);
    expect(existsSync(deadOld)).toBe(false);
    expect(existsSync(deadRecent)).toBe(true);
    expect(existsSync(aliveOld)).toBe(true);
  });
});
