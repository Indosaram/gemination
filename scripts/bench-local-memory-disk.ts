/** Disk allocation supplement; measurements include bulk + 16 short message pairs. */
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
function argument(name: string, fallback?: string): string | undefined {
  const index = process.argv.indexOf(name); return index < 0 ? fallback : process.argv[index + 1];
}
function usage(root: string): { logical_file_bytes: number; allocated_file_and_directory_bytes: number; files: number; directories: number } {
  const result = { logical_file_bytes: 0, allocated_file_and_directory_bytes: 0, files: 0, directories: 0 };
  const seen = new Set<string>();
  function visit(path: string, directory: boolean): void {
    const info = statSync(path), key = String(info.dev) + ":" + String(info.ino);
    assert(Number.isSafeInteger(info.blocks), "Filesystem allocation data is unavailable");
    if (!seen.has(key)) { seen.add(key); result.allocated_file_and_directory_bytes += info.blocks * 512; }
    if (directory) {
      result.directories++;
      for (const entry of readdirSync(path, { withFileTypes: true })) {
        if (entry.isDirectory()) visit(join(path, entry.name), true);
        else if (entry.isFile()) visit(join(path, entry.name), false);
        else throw new Error("Unexpected link or special file in isolated storage fixture");
      }
    } else { result.files++; result.logical_file_bytes += info.size; }
  }
  visit(root, true);
  return result;
}
const gatewayBin = resolve(argument("--gateway-bin", "")!);
assert(argument("--gateway-bin"), "Provide the built --gateway-bin");
const root = mkdtempSync(join(process.cwd(), ".gemination-test-memory-disk-"));
const results: any[] = [];
let child: Bun.Subprocess<"ignore", "pipe", "pipe"> | undefined;
for (const signal of ["SIGTERM", "SIGINT"] as const) process.once(signal, () => { child?.kill("SIGTERM"); process.exit(143); });
try {
  for (const kind of ["omp", "local"]) {
    const directory = join(root, kind);
    mkdirSync(directory, { recursive: true, mode: 0o700 });
    const config = join(directory, "config.json");
    writeFileSync(config, JSON.stringify({ gatewayBin, ompRoot: argument("--omp-root", "/home/ubuntu/.bun/install/global"),
      ompBin: argument("--omp-bin", "/usr/local/bin/omp"), expectedSDKVersion: "18.20.0", bytes: 8 << 20, queries: 32, rounds: 1, root: directory }), { mode: 0o600 });
    child = Bun.spawn([process.execPath, "--no-env-file", "scripts/bench-local-memory.ts", "--worker", kind, "--config", config], {
      env: { PATH: process.env.PATH ?? "", PI_CODING_AGENT_DIR: join(directory, "omp-config"), XDG_CONFIG_HOME: join(directory, "config"),
        XDG_CACHE_HOME: join(directory, "cache"), XDG_STATE_HOME: join(directory, "state") }, stdin: "ignore", stdout: "pipe", stderr: "pipe",
    });
    const timeout = setTimeout(() => child?.kill("SIGTERM"), 120_000);
    const [stdout, stderr, code] = await Promise.all([new Response(child.stdout).text(), new Response(child.stderr).text(), child.exited]);
    clearTimeout(timeout); child = undefined;
    assert.equal(code, 0, stderr + stdout);
    const checked = JSON.parse(stdout);
    results.push({ name: checked.name, status: checked.status, corpus: checked.corpus,
      incremental_native_message_bytes: checked.incremental.native_message_bytes,
      incremental_appends: checked.incremental.count, storage: usage(join(directory, kind === "omp" ? "sessions" : "state")) });
  }
  assert.deepEqual(results[0].corpus, results[1].corpus);
  assert.equal(results[0].incremental_native_message_bytes, results[1].incremental_native_message_bytes);
  const report = { schema: "gemination.local-memory-disk.v1", status: "PASS", measured_at: new Date().toISOString(),
    scope: "Native bulk corpus plus 16 two-message appends; no timing comparison. Local storage also includes one small sibling-session isolation fixture.",
    method: "Sum stat.blocks * 512 for unique regular-file and directory inodes; logical bytes sum regular file sizes. Excludes temporary comparison copies outside storage roots.",
    gateway_binary_sha256: createHash("sha256").update(readFileSync(gatewayBin)).digest("hex"),
    script_sha256: createHash("sha256").update(readFileSync(fileURLToPath(import.meta.url))).digest("hex"),
    results, ratios_local_over_sdk: { logical_file_bytes: results[1].storage.logical_file_bytes / results[0].storage.logical_file_bytes,
      allocated_file_and_directory_bytes: results[1].storage.allocated_file_and_directory_bytes / results[0].storage.allocated_file_and_directory_bytes } };
  const serialized = JSON.stringify(report, null, 2) + "\n";
  if (argument("--output")) writeFileSync(resolve(argument("--output")!), serialized);
  process.stdout.write(serialized);
} finally { if (child) { child.kill("SIGTERM"); await child.exited; } rmSync(root, { recursive: true, force: true }); }
