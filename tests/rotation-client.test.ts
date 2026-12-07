import { afterEach, describe, expect, test } from "bun:test";
import {
  chmodSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  candidateCoreBinaries,
  installBuiltBinary,
  rotationBinaryName,
} from "../src/rotation-client.ts";

const tempDirs: string[] = [];

function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  while (tempDirs.length > 0) {
    rmSync(tempDirs.pop()!, { recursive: true, force: true });
  }
});

describe("rotationBinaryName and candidateCoreBinaries", () => {
  test("selects platform-specific binary filename", () => {
    expect(rotationBinaryName("win32")).toBe("rotation-core.exe");
    expect(rotationBinaryName("linux")).toBe("rotation-core");
    expect(rotationBinaryName("darwin")).toBe("rotation-core");
  });

  test("resolves override, bin, and CARGO_TARGET_DIR with matching executable suffix", () => {
    const targetDir = join("custom", "target");
    const winCandidates = candidateCoreBinaries(
      {
        GEMINATION_ROTATION_CORE: "C:\\override\\rotation-core.exe",
        CARGO_TARGET_DIR: targetDir,
      } as NodeJS.ProcessEnv,
      "win32",
    );
    expect(winCandidates[0]).toBe("C:\\override\\rotation-core.exe");
    expect(winCandidates[1]?.endsWith(join("bin", "rotation-core.exe"))).toBe(true);
    expect(winCandidates).toContain(join(targetDir, "release", "rotation-core.exe"));
    expect(winCandidates).toContain(join(targetDir, "debug", "rotation-core.exe"));
    expect(winCandidates[winCandidates.length - 1]?.endsWith(join("target", "release", "rotation-core.exe"))).toBe(true);

    const linuxCandidates = candidateCoreBinaries(
      { CARGO_TARGET_DIR: targetDir } as NodeJS.ProcessEnv,
      "linux",
    );
    expect(linuxCandidates[0]?.endsWith(join("bin", "rotation-core"))).toBe(true);
    expect(linuxCandidates).toContain(join(targetDir, "release", "rotation-core"));
    expect(linuxCandidates).toContain(join(targetDir, "debug", "rotation-core"));
    expect(linuxCandidates[linuxCandidates.length - 1]?.endsWith(join("target", "release", "rotation-core"))).toBe(true);
  });
});

describe("installBuiltBinary", () => {
  test("copies synchronously into nested dir, replaces existing file, leaves no temp files, and sets 0755 on POSIX", () => {
    const dir = makeTempDir("gemination-rot-install-");
    const src = join(dir, "built-bin");
    const destDir = join(dir, "nested", "bin");
    const dest = join(destDir, "rotation-core");

    const script = "#!/bin/sh\nprintf ok\n";
    writeFileSync(src, script, "utf8");
    if (process.platform !== "win32") {
      chmodSync(src, 0o644);
    }

    mkdirSync(destDir, { recursive: true });
    writeFileSync(dest, "stale-binary", "utf8");

    const installed = installBuiltBinary(src, dest);
    expect(installed).toBe(dest);
    expect(readFileSync(dest, "utf8")).toBe(script);
    expect(readdirSync(destDir)).toEqual(["rotation-core"]);

    // Verify creation from scratch when destination parent directory does not yet exist.
    const freshDest = join(dir, "fresh", "sub", "rotation-core");
    expect(installBuiltBinary(src, freshDest)).toBe(freshDest);
    expect(readFileSync(freshDest, "utf8")).toBe(script);
    expect(readdirSync(join(dir, "fresh", "sub"))).toEqual(["rotation-core"]);

    if (process.platform !== "win32") {
      expect(statSync(freshDest).mode & 0o777).toBe(0o755);
      const run = Bun.spawnSync([freshDest], { stdout: "pipe", stderr: "pipe" });
      expect(run.exitCode).toBe(0);
      expect(new TextDecoder().decode(run.stdout)).toBe("ok");
    }
  });

  test("preserves existing destination and leaves no temp files when source is missing", () => {
    const dir = makeTempDir("gemination-rot-missing-");
    const dest = join(dir, "bin", "rotation-core");
    mkdirSync(join(dir, "bin"), { recursive: true });
    writeFileSync(dest, "existing-good-binary", "utf8");

    expect(() => installBuiltBinary(join(dir, "does-not-exist"), dest)).toThrow();
    expect(readFileSync(dest, "utf8")).toBe("existing-good-binary");
    expect(readdirSync(join(dir, "bin"))).toEqual(["rotation-core"]);
  });

  test("cleans up staged temp file when rename fails", () => {
    const dir = makeTempDir("gemination-rot-rename-fail-");
    const src = join(dir, "built-bin");
    const destDir = join(dir, "bin");
    const destAsDirectory = join(destDir, "rotation-core");
    writeFileSync(src, "binary-bytes", "utf8");
    mkdirSync(destAsDirectory, { recursive: true });

    expect(() => installBuiltBinary(src, destAsDirectory)).toThrow();
    expect(readdirSync(destDir)).toEqual(["rotation-core"]);
  });
});
