import { expect, spyOn, test } from "bun:test";
import { mkdtempSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { browserEnvironment } from "../src/aside-environment.ts";
import { dedicatedDirectory } from "../src/chromium-settings.ts";

// Temporary, for the pull request: times the Windows profile check, compares
// ways to declare its native reader, and reads where Constrained Language
// mode stops it. Removed before merge.

// The reader of commit 2e08e3b, which compiled it with Add-Type.
const reader = `using System;
using System.ComponentModel;
using System.Runtime.InteropServices;
using Microsoft.Win32.SafeHandles;
public sealed class GeminationEntry {
  public int Attributes = -1;
  public byte[] Security;
  [DllImport("kernel32.dll", CharSet = CharSet.Unicode, SetLastError = true)]
  static extern SafeFileHandle CreateFileW(string name, int access, int share, IntPtr security, int disposition, int flags, IntPtr template);
  [DllImport("kernel32.dll", SetLastError = true)]
  static extern bool GetFileInformationByHandleEx(SafeFileHandle file, int infoClass, [Out] int[] info, int size);
  [DllImport("advapi32.dll")]
  static extern int GetSecurityInfo(SafeFileHandle file, int type, int info, IntPtr owner, IntPtr group, IntPtr dacl, IntPtr sacl, out IntPtr descriptor);
  [DllImport("advapi32.dll")]
  static extern int GetSecurityDescriptorLength(IntPtr descriptor);
  [DllImport("kernel32.dll")]
  static extern IntPtr LocalFree(IntPtr memory);
  public static GeminationEntry Read(string path) {
    GeminationEntry entry = new GeminationEntry();
    using (SafeFileHandle file = CreateFileW(path, 0x20080, 7, IntPtr.Zero, 3, 0x2200000, IntPtr.Zero)) {
      if (file.IsInvalid) {
        int error = Marshal.GetLastWin32Error();
        if (error == 2 || error == 3) return entry;
        throw new Win32Exception(error);
      }
      int[] tag = new int[2];
      if (!GetFileInformationByHandleEx(file, 9, tag, 8)) throw new Win32Exception(Marshal.GetLastWin32Error());
      IntPtr descriptor;
      int status = GetSecurityInfo(file, 1, 5, IntPtr.Zero, IntPtr.Zero, IntPtr.Zero, IntPtr.Zero, out descriptor);
      if (status != 0) throw new Win32Exception(status);
      try {
        entry.Security = new byte[GetSecurityDescriptorLength(descriptor)];
        Marshal.Copy(descriptor, entry.Security, 0, entry.Security.Length);
      } finally {
        LocalFree(descriptor);
      }
      entry.Attributes = tag[0];
      return entry;
    }
  }
}`;

test.if(process.platform === "win32")("measure the Windows profile check", () => {
  const root = realpathSync.native(mkdtempSync(join(tmpdir(), "gemination-measure-")));
  const powershell = join(process.env.SystemRoot ?? "C:\\Windows", "System32", "WindowsPowerShell", "v1.0", "powershell.exe");
  const ms = (run: () => unknown) => {
    const start = performance.now();
    run();
    return Math.round(performance.now() - start);
  };
  // The check's environment, as keepPrivate passes it.
  const session = (script: string, env: Readonly<Record<string, string>> = {}) => {
    const start = performance.now();
    const result = Bun.spawnSync([powershell, "-NoProfile", "-NonInteractive", "-EncodedCommand", Buffer.from(script, "utf16le").toString("base64")],
      { env: { ...browserEnvironment(), ...env }, stdout: "pipe", stderr: "pipe" });
    const errors = result.stderr.toString().replace(/#< CLIXML[\s\S]*?<\/Objs>/g, "").trim().slice(0, 300);
    return { ms: Math.round(performance.now() - start), exitCode: result.exitCode, out: result.stdout.toString().trim().slice(0, 400), errors };
  };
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
    const bare = Array.from({ length: 5 }, () => session("exit 0").ms);
    const check = Array.from({ length: 5 }, () => ms(() => dedicatedDirectory(profile, process.execPath)));
    // The same C# reader, compiled without a cmdlet.
    const codeDom = Array.from({ length: 3 }, () => session(`$watch = [System.Diagnostics.Stopwatch]::StartNew()
$options = [System.CodeDom.Compiler.CompilerParameters]::new()
$options.GenerateInMemory = $true
$null = $options.ReferencedAssemblies.Add('System.dll')
$compiled = [Microsoft.CSharp.CSharpCodeProvider]::new().CompileAssemblyFromSource($options, $env:GEMINATION_MEASURE_SOURCE)
"compiled in $($watch.ElapsedMilliseconds) ms, errors $($compiled.Errors.HasErrors)"`, { GEMINATION_MEASURE_SOURCE: reader }));
    // Loading the module that holds Add-Type, and Add-Type itself.
    const moduleLoad = session(`$watch = [System.Diagnostics.Stopwatch]::StartNew()
$null = Get-Random
"loaded in $($watch.ElapsedMilliseconds) ms"`);
    const addType = session(`$watch = [System.Diagnostics.Stopwatch]::StartNew()
Add-Type -TypeDefinition $env:GEMINATION_MEASURE_SOURCE
"added in $($watch.ElapsedMilliseconds) ms"`, { GEMINATION_MEASURE_SOURCE: reader });
    const constrained = session(`$program = $env:GEMINATION_MEASURE_PROGRAM
$ExecutionContext.SessionState.LanguageMode = 'ConstrainedLanguage'
try { Invoke-Expression $program } catch { "$($_.FullyQualifiedErrorId) | $($_.InvocationInfo.Line) | $($_.Exception.Message)"; exit 1 }`,
    { GEMINATION_MEASURE_PROGRAM: program, GEMINATION_PROFILE_PATH: profile, GEMINATION_PROFILE_ACCESS: "check" });
    console.log("GEMINATION_MEASURE " + JSON.stringify({ bare, check, codeDom, moduleLoad, addType, constrained }));
    expect(check).toHaveLength(5);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
}, 240_000);
