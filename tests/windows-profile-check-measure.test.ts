import { expect, spyOn, test } from "bun:test";
import { mkdtempSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { browserEnvironment } from "../src/aside-environment.ts";
import { dedicatedDirectory } from "../src/chromium-settings.ts";

// Temporary, for the pull request: times the Windows profile check and reads
// where Constrained Language mode stops it. Removed before merge.
test.if(process.platform === "win32")("measure the Windows profile check", () => {
  const root = realpathSync.native(mkdtempSync(join(tmpdir(), "gemination-measure-")));
  const powershell = join(process.env.SystemRoot ?? "C:\\Windows", "System32", "WindowsPowerShell", "v1.0", "powershell.exe");
  const ms = (run: () => unknown) => {
    const start = performance.now();
    run();
    return Math.round(performance.now() - start);
  };
  const session = (script: string, env: Readonly<Record<string, string>> = {}) => Bun.spawnSync(
    [powershell, "-NoProfile", "-NonInteractive", "-EncodedCommand", Buffer.from(script, "utf16le").toString("base64")],
    { env: { ...browserEnvironment(), ...env }, stdout: "pipe", stderr: "pipe" });
  try {
    const profile = dedicatedDirectory(join(root, "profile"), process.execPath);
    let program = "";
    const realSpawn = Bun.spawnSync;
    const spawn = spyOn(Bun, "spawnSync").mockImplementation(((...args: Parameters<typeof Bun.spawnSync>) => {
      const at = args[0].indexOf("-EncodedCommand");
      if (at >= 0) program = Buffer.from(args[0][at + 1] ?? "", "base64").toString("utf16le");
      return realSpawn(...args);
    }) as typeof Bun.spawnSync);
    try {
      dedicatedDirectory(profile, process.execPath);
    } finally {
      spawn.mockRestore();
    }
    const bare = Array.from({ length: 5 }, () => ms(() => session("exit 0")));
    const check = Array.from({ length: 5 }, () => ms(() => dedicatedDirectory(profile, process.execPath)));
    const source = /Add-Type -TypeDefinition @'\r?\n([\s\S]*?)\r?\n'@/.exec(program)?.[1];
    const addType = source === undefined ? [] : Array.from({ length: 5 }, () =>
      session("[int](Measure-Command { Add-Type -TypeDefinition $env:GEMINATION_MEASURE_SOURCE }).TotalMilliseconds", { GEMINATION_MEASURE_SOURCE: source }).stdout.toString().trim());
    const constrained = session(`$program = $env:GEMINATION_MEASURE_PROGRAM
$ExecutionContext.SessionState.LanguageMode = 'ConstrainedLanguage'
try { Invoke-Expression $program } catch { "$($_.FullyQualifiedErrorId) | $($_.InvocationInfo.Line) | $($_.Exception.Message)"; exit 1 }`,
    { GEMINATION_MEASURE_PROGRAM: program, GEMINATION_PROFILE_PATH: profile, GEMINATION_PROFILE_ACCESS: "check" });
    console.log("GEMINATION_MEASURE " + JSON.stringify({
      bare, check, addType, constrained: { exitCode: constrained.exitCode, stopped: constrained.stdout.toString().trim(), stderr: constrained.stderr.toString().trim().slice(0, 400) },
    }));
    expect(check).toHaveLength(5);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
}, 180_000);
