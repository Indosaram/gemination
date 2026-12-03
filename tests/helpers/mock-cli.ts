import { chmodSync, copyFileSync, existsSync, linkSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, parse } from "node:path";

let compiledWinDispatcher: string | null = null;
let dispatcherTempDir: string | null = null;

function ensureWinDispatcher(): string {
  if (compiledWinDispatcher && existsSync(compiledWinDispatcher)) {
    return compiledWinDispatcher;
  }
  dispatcherTempDir = mkdtempSync(join(tmpdir(), "gemination-mock-disp-"));
  const srcPath = join(dispatcherTempDir, "dispatcher.ts");
  const outPath = join(dispatcherTempDir, "dispatcher.exe");
  writeFileSync(
    srcPath,
    [
      'import { existsSync } from "node:fs";',
      'import { dirname, join, parse } from "node:path";',
      'import { pathToFileURL } from "node:url";',
      "const parsed = parse(process.execPath);",
      'const impl = join(dirname(process.execPath), `${parsed.name}.impl.mjs`);',
      "if (!existsSync(impl)) process.exit(127);",
      "await import(pathToFileURL(impl).href);",
      "",
    ].join("\n"),
    "utf8",
  );
  const built = Bun.spawnSync([process.execPath, "build", "--compile", srcPath, "--outfile", outPath], {
    stdout: "pipe",
    stderr: "pipe",
  });
  if (built.exitCode !== 0) {
    throw new Error(
      `Failed to compile Windows mock dispatcher: ${Buffer.from(built.stderr).toString("utf8")}`,
    );
  }
  compiledWinDispatcher = outPath;
  process.on("exit", () => {
    if (dispatcherTempDir) {
      try {
        rmSync(dispatcherTempDir, { recursive: true, force: true });
      } catch {
        // Ignore transient Windows handle locks at process teardown.
      }
    }
  });
  return outPath;
}

/**
 * Compile the Windows dispatcher before a file's tests, so the build does not
 * run inside the first test that creates a mock CLI and count against its
 * timeout. Does nothing on POSIX. Call it from `beforeAll` with a long timeout.
 */
export function prepareMockCli(): void {
  if (process.platform === "win32") ensureWinDispatcher();
}

/**
 * Create an executable mock CLI binary inside `dir` backed by `jsBody` executed via Bun.
 * On POSIX this writes a lightweight `#!/usr/bin/env sh` wrapper calling `bun`.
 * On Windows this writes a `.impl.mjs` paired with a compiled native `.exe` dispatcher so `CreateProcess` / `Bun.spawn` works without `.cmd`.
 */
export function makeMockCli(dir: string, baseName: string, jsBody: string): string {
  const stem = baseName.replace(/\.(sh|cmd|exe)$/i, "");
  const implPath = join(dir, `${stem}.impl.mjs`);
  writeFileSync(implPath, jsBody, "utf8");

  if (process.platform === "win32") {
    const dispatcher = ensureWinDispatcher();
    const exePath = join(dir, `${stem}.exe`);
    try {
      linkSync(dispatcher, exePath);
    } catch {
      copyFileSync(dispatcher, exePath);
    }
    return exePath;
  }

  const shPath = join(dir, stem);
  writeFileSync(shPath, `#!/usr/bin/env sh\nexec bun "${implPath}" "$@"\n`, "utf8");
  chmodSync(shPath, 0o755);
  return shPath;
}

const WINDOWS_REMOVAL_LOCKS: Record<string, true> = { EBUSY: true, EPERM: true, ENOTEMPTY: true };

/**
 * Remove a directory that held mock CLIs. Windows can keep a mock executable or its module
 * locked for a moment after the process exits, and nothing reports the release, so a locked
 * removal is retried with a short linear backoff, like Node's `rmSync` `maxRetries` (which Bun
 * accepts but does not apply). A lock that outlasts the retries is still thrown.
 */
export async function removeMockCliDir(dir: string): Promise<void> {
  for (let attempt = 1; ; attempt++) {
    try {
      rmSync(dir, { recursive: true, force: true });
      return;
    } catch (error) {
      const code = error instanceof Error && "code" in error ? error.code : undefined;
      if (process.platform !== "win32" || attempt === 8 || typeof code !== "string" || !Object.hasOwn(WINDOWS_REMOVAL_LOCKS, code)) {
        throw error;
      }
      await Bun.sleep(50 * attempt);
    }
  }
}
