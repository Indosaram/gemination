import { chmodSync, copyFileSync, existsSync, mkdirSync, renameSync, rmSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

/**
 * Client for the Rust `rotation-core` sidecar.
 *
 * Transport: length-prefixed JSON frames (4-byte big-endian length + UTF-8 body) over the child's
 * stdin/stdout. Chosen over a napi addon because:
 *  - the repository ships `src/cli.ts` as a Bun entrypoint with no native build step in `package.json`,
 *    and an addon would force every `bun install` (and every CI job) to compile Rust;
 *  - a sidecar keeps the process boundary explicit: the core owns no files and no credentials, so a
 *    crash or a protocol error costs a restart, never data;
 *  - the same binary serves the CLI, the MCP server, and the benchmark, and can be replaced per-arch.
 *
 * If the binary is missing, the client builds it once with cargo (when cargo is available) and then
 * reuses it. No JavaScript re-implementation of the hot paths exists, so there is nothing to drift.
 */

const MODULE_DIR = dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = resolve(MODULE_DIR, "..");
const CORE_CRATE_DIR = join(REPO_ROOT, "crates", "rotation-core");

export class RotationCoreUnavailable extends Error {}

export interface CorePaths {
  binary: string | null;
  cargo: string | null;
}

export function rotationBinaryName(platform: NodeJS.Platform = process.platform): string {
  return platform === "win32" ? "rotation-core.exe" : "rotation-core";
}

export function candidateCoreBinaries(
  env: NodeJS.ProcessEnv = process.env,
  platform: NodeJS.Platform = process.platform,
): string[] {
  const binName = rotationBinaryName(platform);
  const candidates: string[] = [];
  const override = env.GEMINATION_ROTATION_CORE?.trim();
  if (override) candidates.push(override);
  candidates.push(join(CORE_CRATE_DIR, "bin", binName));
  const targetDir = env.CARGO_TARGET_DIR?.trim();
  if (targetDir) {
    candidates.push(join(targetDir, "release", binName));
    candidates.push(join(targetDir, "debug", binName));
  }
  candidates.push(join(CORE_CRATE_DIR, "target", "release", binName));
  return candidates;
}

function findCargo(): string | null {
  const fromPath = Bun.which("cargo");
  if (fromPath) return fromPath;
  const cargoName = process.platform === "win32" ? "cargo.exe" : "cargo";
  const userHome = process.env.HOME?.trim() || process.env.USERPROFILE?.trim();
  const cargoHomes = [
    process.env.CARGO_HOME?.trim(),
    userHome ? join(userHome, ".cargo") : undefined,
  ];
  for (const home of cargoHomes) {
    if (!home) continue;
    const candidate = join(home, "bin", cargoName);
    if (existsSync(candidate)) return candidate;
  }
  return null;
}

export function resolveCorePaths(): CorePaths {
  const binary = candidateCoreBinaries().find((path) => existsSync(path)) ?? null;
  return { binary, cargo: findCargo() };
}

export function coreBuildCommand(): string {
  return "bun run core:build";
}

function cargoEnv(): Record<string, string> {
  const env: Record<string, string> = {};
  for (const [key, value] of Object.entries(process.env)) {
    if (typeof value === "string") env[key] = value;
  }
  return env;
}

/**
 * Synchronously copy a built sidecar binary into place via a same-directory temp file.
 * Ensures executable permissions on POSIX and avoids ETXTBSY / partial writes.
 */
export function installBuiltBinary(
  source: string,
  destination: string,
  platform: NodeJS.Platform = process.platform,
): string {
  mkdirSync(dirname(destination), { recursive: true });
  const tempDest = `${destination}.tmp-${process.pid}-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
  try {
    copyFileSync(source, tempDest);
    if (platform !== "win32") {
      chmodSync(tempDest, 0o755);
    }
    renameSync(tempDest, destination);
  } catch (err) {
    try {
      rmSync(tempDest, { force: true });
    } catch {
      // Best-effort cleanup of the staged temp file.
    }
    throw err;
  }
  return destination;
}

/**
 * Build the sidecar with cargo into `crates/rotation-core/bin/rotation-core`.
 * Returns the binary path. Throws a message naming the fix when cargo is unavailable.
 */
export function buildRotationCore(): string {
  const cargo = findCargo();
  if (!cargo) {
    throw new RotationCoreUnavailable(
      `rotation-core 바이너리가 없고 cargo도 찾을 수 없습니다. Rust 툴체인을 설치한 뒤 \`${coreBuildCommand()}\`를 실행하세요.`,
    );
  }
  const outDir = join(CORE_CRATE_DIR, "bin");
  mkdirSync(outDir, { recursive: true });
  const builtName = rotationBinaryName();
  const targetDir = process.env.CARGO_TARGET_DIR?.trim();
  const built = targetDir
    ? join(targetDir, "release", builtName)
    : join(CORE_CRATE_DIR, "target", "release", builtName);

  // Offline first (deterministic, no network); a cold crate cache needs one online fetch.
  const runBuild = (offline: boolean): { exitCode: number; stderr: string } => {
    const result = Bun.spawnSync(
      [cargo, "build", "--release", ...(offline ? ["--offline"] : []), "--bin", "rotation-core"],
      { cwd: CORE_CRATE_DIR, env: cargoEnv(), stdout: "pipe", stderr: "pipe" },
    );
    return { exitCode: result.exitCode ?? 1, stderr: new TextDecoder().decode(result.stderr).trim() };
  };
  let build = runBuild(true);
  if (build.exitCode !== 0) build = runBuild(false);
  if (build.exitCode !== 0 || !existsSync(built)) {
    throw new RotationCoreUnavailable(
      `rotation-core 빌드 실패 (exit ${build.exitCode}). ${build.stderr.slice(0, 600) || "cargo 출력 없음"}`
      + " Rust 툴체인과 CARGO_HOME을 확인한 뒤 `bun run core:build`를 실행하세요.",
    );
  }
  const destination = join(outDir, builtName);
  return installBuiltBinary(built, destination);
}

export function ensureRotationCore(): string {
  const { binary } = resolveCorePaths();
  if (binary) return binary;
  return buildRotationCore();
}

export interface CoreClientOptions {
  binaryPath?: string;
  /** Auto-build when the binary is missing (default true). */
  autoBuild?: boolean;
}

interface PendingFrame {
  resolve: (value: unknown) => void;
  reject: (error: Error) => void;
}

export class RotationCoreClient {
  private readonly binaryPath: string;
  private proc: Bun.Subprocess<"pipe", "pipe", "inherit"> | null = null;
  private buffer = new Uint8Array(0);
  private readonly pending: PendingFrame[] = [];
  private workContextProtocol: Promise<{ protocol: number }> | undefined;
  private nextId = 1;
  private closed = false;

  constructor(options: CoreClientOptions = {}) {
    this.binaryPath = options.binaryPath
      ?? (options.autoBuild === false ? resolveCorePaths().binary : null)
      ?? ensureRotationCore();
    if (!this.binaryPath) {
      throw new Error(`rotation-core 바이너리를 찾을 수 없습니다. \`${coreBuildCommand()}\`를 실행하세요.`);
    }
  }

  private ensureProcess(): Bun.Subprocess<"pipe", "pipe", "inherit"> {
    if (this.proc) return this.proc;
    const proc = Bun.spawn([this.binaryPath], {
      stdin: "pipe",
      stdout: "pipe",
      stderr: "inherit",
      env: cargoEnv(),
    });
    // The sidecar stays ref'd so in-flight requests resolve; hosts close it explicitly
    // (`closeRotationCore`) at their exit point, which also stops the child.
    this.proc = proc;
    void this.pump(proc);
    return proc;
  }

  private async pump(proc: Bun.Subprocess<"pipe", "pipe", "inherit">): Promise<void> {
    const reader = proc.stdout.getReader();
    try {
      for (;;) {
        const chunk = await reader.read();
        if (chunk.done) break;
        const merged = new Uint8Array(this.buffer.length + chunk.value.length);
        merged.set(this.buffer);
        merged.set(chunk.value, this.buffer.length);
        this.buffer = merged;
        this.drain();
      }
    } catch (err) {
      this.failAll(err instanceof Error ? err : new Error(String(err)));
    } finally {
      reader.releaseLock();
      this.failAll(new Error("rotation-core 프로세스가 종료되었습니다."));
      this.proc = null;
      this.workContextProtocol = undefined;
    }
  }

  private drain(): void {
    for (;;) {
      if (this.buffer.length < 4) return;
      const length = new DataView(this.buffer.buffer, this.buffer.byteOffset, 4).getUint32(0, false);
      if (this.buffer.length < 4 + length) return;
      const body = this.buffer.subarray(4, 4 + length);
      this.buffer = this.buffer.subarray(4 + length);
      const pending = this.pending.shift();
      if (!pending) continue;
      try {
        const parsed = JSON.parse(new TextDecoder().decode(body)) as {
          ok: boolean;
          result?: unknown;
          error?: string;
        };
        if (!parsed.ok) {
          pending.reject(new Error(parsed.error ?? "rotation-core 오류"));
        } else {
          pending.resolve(parsed.result);
        }
      } catch (err) {
        pending.reject(err instanceof Error ? err : new Error(String(err)));
      }
    }
  }

  private failAll(error: Error): void {
    while (this.pending.length > 0) {
      this.pending.shift()?.reject(error);
    }
  }

  private async request<T>(payload: Record<string, unknown>): Promise<T> {
    if (this.closed) {
      throw new Error("rotation-core 클라이언트가 이미 종료되었습니다.");
    }
    const proc = this.ensureProcess();
    const id = this.nextId++;
    const frame = new TextEncoder().encode(JSON.stringify({ ...payload, id }));
    const header = new Uint8Array(4);
    new DataView(header.buffer).setUint32(0, frame.length, false);
    const { promise, resolve: settle, reject: fail } = Promise.withResolvers<T>();
    this.pending.push({ resolve: (value) => settle(value as T), reject: fail });
    proc.stdin.write(header);
    proc.stdin.write(frame);
    await proc.stdin.flush();
    return promise;
  }
  select<T>(input: { state: unknown; names: string[]; now: number }): Promise<T> {
    return this.request({ op: "select", ...input });
  }

  snapshot<T>(input: {
    baseDir: string;
    profilesRoot: string;
    state: unknown;
    names: string[];
    profiles: Record<string, unknown>;
    now: number;
    policy?: unknown;
  }): Promise<T> {
    return this.request({ op: "snapshot", ...input });
  }

  success<T>(input: { state: unknown; account: string; now: number }): Promise<T> {
    return this.request({ op: "success", ...input });
  }

  failure<T>(input: {
    state: unknown;
    account: string;
    signal?: string;
    status?: number;
    text?: string;
    retryAfterMs?: number;
    now: number;
  }): Promise<T> {
    return this.request({ op: "failure", ...input });
  }

  classify(input: { signal?: string; status?: number; text?: string }): Promise<string> {
    return this.request({ op: "classify", ...input });
  }

  async contextMerge<T>(input: {
    workKey: string;
    previous?: T;
    patch: Record<string, unknown>;
    account?: string;
    now: number;
  }): Promise<T> {
    // A cached binary can predate the work-context merge request.
    this.workContextProtocol ??= this.request<{ protocol: number }>({ op: "ping" });
    const { protocol } = await this.workContextProtocol;
    if (protocol < 2) {
      throw new Error(
        `work_context 기록에는 최신 rotation-core가 필요합니다. \`${coreBuildCommand()}\`를 실행한 뒤 Gemination을 다시 시작하세요. `
        + "GEMINATION_ROTATION_CORE를 사용 중이라면 새 바이너리 경로로 갱신하세요.",
      );
    }
    return this.request({ op: "contextMerge", ...input });
  }

  async close(): Promise<void> {
    if (this.closed) return;
    try {
      await this.request({ op: "shutdown" });
    } catch {
      // Process already gone.
    }
    this.closed = true;
    const proc = this.proc;
    this.proc = null;
    if (proc) {
      proc.kill();
      await proc.exited;
    }
  }
}

let sharedClient: RotationCoreClient | null = null;

export function getRotationCore(): RotationCoreClient {
  if (!sharedClient) sharedClient = new RotationCoreClient();
  return sharedClient;
}

export async function closeRotationCore(): Promise<void> {
  const client = sharedClient;
  sharedClient = null;
  if (client) await client.close();
}
