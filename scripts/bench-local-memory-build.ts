/** Build the local benchmark gateway and bind it to an immutable source-hash manifest. */
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdirSync, readFileSync, readdirSync, writeFileSync } from "node:fs";
import { dirname, join, relative, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const root = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const moduleDirectory = join(root, "providers/gemini-web2api-go/browser");
const index = process.argv.indexOf("--output");
const output = resolve(index < 0 ? join(root, ".gemination-test-memory-gateway-final") : process.argv[index + 1]);
function digest(path: string): string { return createHash("sha256").update(readFileSync(path)).digest("hex"); }
function sourceFiles(path: string): string[] {
  return readdirSync(path, { withFileTypes: true }).flatMap(entry => {
    const child = join(path, entry.name);
    return entry.isDirectory() ? sourceFiles(child) : entry.isFile() && (entry.name.endsWith(".go") && !entry.name.endsWith("_test.go") || entry.name === "go.mod" || entry.name === "go.sum") ? [child] : [];
  }).sort();
}
function snapshot(): Record<string, string> {
  return Object.fromEntries(sourceFiles(moduleDirectory).map(path => [relative(root, path), digest(path)]));
}
const before = snapshot();
const head = Bun.spawnSync(["git", "rev-parse", "HEAD"], { cwd: root, stdout: "pipe", stderr: "pipe" });
const dirty = Bun.spawnSync(["git", "status", "--porcelain"], { cwd: root, stdout: "pipe", stderr: "pipe" });
const go = Bun.spawnSync(["go", "version"], { cwd: moduleDirectory, stdout: "pipe", stderr: "pipe" });
assert.equal(head.exitCode, 0); assert.equal(dirty.exitCode, 0); assert.equal(go.exitCode, 0);
mkdirSync(dirname(output), { recursive: true });
const child = Bun.spawn(["go", "build", "-o", output, "."], { cwd: moduleDirectory, stdout: "pipe", stderr: "pipe" });
const [stdout, stderr, code] = await Promise.all([new Response(child.stdout).text(), new Response(child.stderr).text(), child.exited]);
assert.equal(code, 0, stderr + stdout);
assert.deepEqual(snapshot(), before, "Source files changed while the gateway was building; rebuild before benchmarking");
const manifest = { schema: "gemination.local-memory-build.v1", status: "PASS", created_at: new Date().toISOString(),
  base_commit: head.stdout.toString().trim(), working_tree_dirty: dirty.stdout.byteLength > 0,
  go_version: go.stdout.toString().trim(), build_command: "go build -o <output> .",
  gateway_binary_sha256: digest(output), source_sha256: before };
writeFileSync(output + ".provenance.json", JSON.stringify(manifest, null, 2) + "\n", { mode: 0o600 });
console.log(JSON.stringify({ status: manifest.status, gateway_binary_sha256: manifest.gateway_binary_sha256,
  source_files: Object.keys(before).length, base_commit: manifest.base_commit, working_tree_dirty: manifest.working_tree_dirty }));
