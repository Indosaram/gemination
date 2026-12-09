/**
 * Local-only, consumer-boundary benchmark against the installed OMP SDK.
 *
 * Build the gateway first, then run:
 *   bun scripts/bench-local-memory.ts --gateway-bin /absolute/browser-gateway \
 *     --omp-root /absolute/existing/omp/install --omp-sdk-version 18.20.0 \
 *     --omp-bin /absolute/omp --bytes 8388608 --queries 32 --rounds 3
 *
 * No package install, browser invocation, model request, or model-quality claim.
 * OMP's real SessionManager persists and rebuilds its complete native context.
 * Gemination persists the identical native messages and returns bounded evidence
 * through its authenticated memory HTTP API. The same exact-answer oracle must
 * pass for every query before latency/resource ratios are reported as valid.
 */
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { copyFileSync, createReadStream, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from "node:fs";
import { cpus, platform, arch } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

type NativeMessage = Record<string, unknown>;
type MemoryEvent = { id: string; message: NativeMessage; source_refs: { uri: string }[] };
type Query = { query: string; expected: string; eventID: string; kind: string };
type Config = { gatewayBin: string; ompRoot: string; ompBin: string; expectedSDKVersion: string; sessionFile?: string; bytes: number; queries: number; rounds: number; root: string };
type Phase = { wall_ms: number; cpu_ms: number; count: number; p50_ms?: number; p95_ms?: number; max_ms?: number; output_bytes?: number };
type ProcStats = { cpu_ms: number; peak_rss_kib: number; current_rss_kib: number };
const ownedChildren = new Set<{ kill(signal: "SIGTERM"): void }>();
function ownChild<T extends { kill(signal: "SIGTERM"): void; exited: Promise<number> }>(child: T): T {
  ownedChildren.add(child);
  void child.exited.finally(() => ownedChildren.delete(child));
  return child;
}

const sourceCommit = "31ffee513f27a01bba7d4dfbe12bae239cdc646a";
const sdkName = "@oh-my-pi/pi-coding-agent/session/session-manager";
const benchmarkSession = "bench-main";
const apiKey = "local-benchmark-only-not-a-user-credential";
const clockTicks = (() => {
  const value = Bun.spawnSync(["getconf", "CLK_TCK"], { stdout: "pipe", stderr: "ignore" });
  return Number(value.stdout.toString().trim()) || 100;
})();

function argument(name: string, fallback?: string): string | undefined {
  const index = process.argv.indexOf(name);
  return index < 0 ? fallback : process.argv[index + 1];
}
function numberArgument(name: string, fallback: number, min: number, max: number): number {
  const result = Number(argument(name, String(fallback)));
  assert(Number.isSafeInteger(result) && result >= min && result <= max, `${name} must be ${min}..${max}`);
  return result;
}
function sha(value: string | Uint8Array): string { return createHash("sha256").update(value).digest("hex"); }
async function fileDigest(path: string): Promise<string> {
  const hash = createHash("sha256");
  for await (const chunk of createReadStream(path)) hash.update(chunk);
  return hash.digest("hex");
}
function millis(): number { return performance.now(); }
function cpuMillis(): number { const usage = process.cpuUsage(); return (usage.user + usage.system) / 1000; }
function directoryBytes(path: string): number {
  if (!existsSync(path)) return 0;
  return readdirSync(path, { withFileTypes: true }).reduce((sum, entry) => {
    const child = join(path, entry.name);
    return sum + (entry.isDirectory() ? directoryBytes(child) : entry.isFile() ? statSync(child).size : 0);
  }, 0);
}
function processStats(pid: number): ProcStats {
  if (platform() !== "linux") return { cpu_ms: 0, peak_rss_kib: 0, current_rss_kib: 0 };
  const stat = readFileSync(`/proc/${pid}/stat`, "utf8");
  const fields = stat.slice(stat.lastIndexOf(")") + 2).split(" ");
  const status = readFileSync(`/proc/${pid}/status`, "utf8");
  return {
    cpu_ms: (Number(fields[11]) + Number(fields[12])) * 1000 / clockTicks,
    peak_rss_kib: Number(status.match(/^VmHWM:\s+(\d+)\s+kB$/m)?.[1] ?? 0),
    current_rss_kib: Number(status.match(/^VmRSS:\s+(\d+)\s+kB$/m)?.[1] ?? 0),
  };
}
function memorySnapshot(serverPID?: number): Record<string, number> {
  const clientCurrent = process.memoryUsage().rss / 1024;
  const clientPeak = process.resourceUsage().maxRSS;
  if (!serverPID) return { current_rss_kib: clientCurrent, cumulative_peak_rss_kib: clientPeak };
  const server = processStats(serverPID);
  return { client_current_rss_kib: clientCurrent, client_cumulative_peak_rss_kib: clientPeak,
    server_current_rss_kib: server.current_rss_kib, server_cumulative_peak_rss_kib: server.peak_rss_kib,
    current_rss_sum_kib: clientCurrent + server.current_rss_kib,
    cumulative_peak_rss_sum_kib: clientPeak + server.peak_rss_kib };
}
function summary(samples: number[], cpu: number, outputBytes: number): Phase {
  const sorted = [...samples].sort((a, b) => a - b);
  return { count: samples.length, wall_ms: samples.reduce((a, b) => a + b, 0), cpu_ms: cpu,
    p50_ms: sorted[Math.floor(sorted.length * 0.5)], p95_ms: sorted[Math.min(sorted.length - 1, Math.floor(sorted.length * 0.95))],
    max_ms: sorted.at(-1), output_bytes: outputBytes };
}
function nativeAssistant(content: unknown[], timestamp: number): NativeMessage {
  return { role: "assistant", content, api: "openai-completions", provider: "benchmark", model: "local-no-model",
    stopReason: "stop", timestamp, usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0,
      cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } } };
}

export function corpus(bytes: number, queryCount: number): { events: MemoryEvent[]; queries: Query[]; textBytes: number; messageBytes: number } {
  const count = Math.max(queryCount * 4, Math.ceil(bytes / 3584));
  const textMessageCount = count - Math.floor((count + 1) / 8);
  const targets = new Map<number, Query>();
  const queries: Query[] = [];
  for (let i = 0; i < queryCount; i++) {
    let target = Math.min(count - 1, Math.floor((i + 0.25) * count / queryCount));
    if (target % 8 === 6) target--;
    const suffix = String(i).padStart(4, "0");
    const kind = ["identifier", "path", "symbol", "korean"][i % 4];
    const lookup = ["AUTH_TIMEOUT_" + suffix, `src/modules/worker-${suffix}.ts`, "CommitLedger" + suffix, "프로젝트기록" + suffix][i % 4];
    const answer = "VERIFIED_" + sha(`answer:${i}`).slice(0, 16);
    const expected = `Verification code for ${lookup}: ${answer}.`;
    const query = { query: `Find the verification code for ${lookup}`, expected, eventID: `event-${String(target).padStart(6, "0")}`, kind };
    queries.push(query);
    targets.set(target, query);
  }
  const events: MemoryEvent[] = [];
  let textBytes = 0;
  const filler = "Local transcript material documents verification observations, implementation details, and deterministic progress. ";
  for (let i = 0; i < count; i++) {
    const id = `event-${String(i).padStart(6, "0")}`;
    const fact = targets.get(i)?.expected ?? `Unrelated record ${i}: checksum ${sha(`distractor:${i}`).slice(0, 20)}.`;
    // Facts appear beyond a short-prefix summarizer's reach. Every eighth
    // record is a genuine native tool result with its immediately prior call.
    const prefix = `Archive record ${i}.\n` + filler.repeat(10);
    const size = Math.ceil(bytes / textMessageCount);
    const body = prefix + fact + "\n" + filler.repeat(Math.max(0, Math.ceil((size - prefix.length - fact.length - 1) / filler.length)));
    const content = body.slice(0, Math.max(size, prefix.length + fact.length + 1));
    textBytes += Buffer.byteLength(content);
    let message: NativeMessage;
    if (i % 8 === 6 && i + 1 < count) {
      message = nativeAssistant([{ type: "text", text: "Reading the next archived record." },
        { type: "toolCall", id: `call-${i}`, name: "read_file", arguments: { path: `archive/record-${i + 1}.txt` } }], i + 1);
    } else if (i % 8 === 7) {
      message = { role: "toolResult", toolCallId: `call-${i - 1}`, toolName: "read_file", content: [{ type: "text", text: content }], isError: false, timestamp: i + 1 };
    } else if (i % 2) {
      message = nativeAssistant([{ type: "text", text: content }], i + 1);
    } else {
      message = { role: "user", content, timestamp: i + 1 };
    }
    events.push({ id, message, source_refs: [{ uri: `benchmark://native/${id}` }] });
  }
  // Only count text which actually exists in the immutable corpus, excluding
  // filler replaced by native tool-call messages.
  textBytes = events.reduce((sum, event) => sum + Buffer.byteLength(messageText(event.message)), 0);
  return { events, queries, textBytes, messageBytes: events.reduce((sum, event) => sum + Buffer.byteLength(JSON.stringify(event.message)), 0) };
}
function messageText(message: NativeMessage): string {
  if (typeof message.content === "string") return message.content;
  if (!Array.isArray(message.content)) return "";
  return message.content.map(block => block && typeof block.text === "string" ? block.text : "").join("\n");
}
function oracle(serializedContext: string, query: Query): void {
  assert(serializedContext.includes(query.expected), `Missing ${query.kind} evidence from ${query.eventID}: ${query.query}`);
  assert(!serializedContext.includes("SIBLING_SESSION_SECRET"), "Cross-session evidence leak");
}
function phase(start: number, cpu: number, count: number): Phase {
  return { wall_ms: millis() - start, cpu_ms: cpuMillis() - cpu, count };
}
function incrementalEvents(turn: number): MemoryEvent[] {
  return [
    { id: `incremental-user-${turn}`, message: { role: "user", content: `Incremental turn ${turn}: preserve the current implementation decision and continue the project.`, timestamp: 1_000_000 + turn * 2 }, source_refs: [{ uri: `benchmark://incremental/user-${turn}` }] },
    { id: `incremental-assistant-${turn}`, message: nativeAssistant([{ type: "text", text: `Recorded incremental decision ${turn}; the next task remains available in local history.` }], 1_000_001 + turn * 2), source_refs: [{ uri: `benchmark://incremental/assistant-${turn}` }] },
  ];
}

async function ompWorker(config: Config): Promise<unknown> {
  const data = corpus(config.bytes, config.queries);
  // Only the SDK's local session/storage API is invoked. Network use is a hard
  // failure, including an accidental future model-provider initialization.
  globalThis.fetch = (() => { throw new Error("OMP benchmark permits no network requests"); }) as typeof fetch;
  const importStart = millis();
  const resolved = Bun.resolveSync(sdkName, config.ompRoot);
  const installedPackage = JSON.parse(readFileSync(resolve(dirname(resolved), "../../package.json"), "utf8"));
  assert.equal(installedPackage.version, config.expectedSDKVersion, "Installed SDK does not match the explicitly pinned benchmark version");
  const moduleDigest = sha(readFileSync(resolved));
  if (installedPackage.version === "18.20.0") assert.equal(moduleDigest, "3a71c8366891b530e032b451218bad3c4e94806d09bb889184c1622129764561", "Installed SDK differs from the official v18.20.0 source");
  const { SessionManager } = await import(resolved);
  const importMs = millis() - importStart;
  const importMemory = memorySnapshot();
  const sessionDirectory = join(config.root, "sessions");
  mkdirSync(sessionDirectory, { recursive: true });
  let manager = SessionManager.create(config.root, sessionDirectory);
  const start = millis(), cpu = cpuMillis();
  for (let i = 0; i < data.events.length; i++) {
    manager.appendMessage(data.events[i].message);
    if ((i + 1) % 256 === 0) await manager.flush();
  }
  await manager.flush();
  const ingest = phase(start, cpu, data.events.length);
  const ingestMemory = memorySnapshot();
  const sessionFile = manager.getSessionFile();
  assert(typeof sessionFile === "string" && existsSync(sessionFile), "OMP did not persist a native session");
  const samples: number[] = [];
  let outputBytes = 0;
  const queryCPU = cpuMillis();
  for (let round = 0; round < config.rounds; round++) for (const query of data.queries) {
    const before = millis();
    const serialized = JSON.stringify(manager.buildSessionContext().messages);
    oracle(serialized, query);
    outputBytes += Buffer.byteLength(serialized);
    samples.push(millis() - before);
  }
  const warm = summary(samples, cpuMillis() - queryCPU, outputBytes);
  const warmMemory = memorySnapshot();
  await manager.close();
  const reopenStart = millis(), reopenCPU = cpuMillis();
  manager = await SessionManager.open(sessionFile, sessionDirectory, undefined, { initialCwd: config.root, suppressBreadcrumb: true, throwIfMissing: true });
  const recovered = JSON.stringify(manager.buildSessionContext().messages);
  for (const query of data.queries) oracle(recovered, query);
  const reopen = phase(reopenStart, reopenCPU, data.queries.length);
  const reopenMemory = memorySnapshot();
  const storedBytes = directoryBytes(sessionDirectory);
  const peakRSS = process.resourceUsage().maxRSS;
  // Keep the identical bulk corpus for the separately measured compiled CLI.
  // The incremental supplement is measured only after all bulk phases finish.
  const cliFixture = join(config.root, "baseline-corpus.jsonl");
  copyFileSync(sessionFile, cliFixture);
  const incrementalSamples: number[] = [];
  const incrementalCPU = cpuMillis();
  for (let turn = 0; turn < 16; turn++) {
    const events = incrementalEvents(turn), before = millis();
    for (const event of events) manager.appendMessage(event.message);
    await manager.flush();
    incrementalSamples.push(millis() - before);
  }
  const incremental = { ...summary(incrementalSamples, cpuMillis() - incrementalCPU, 0),
    scope: "16 two-message appends after the bulk corpus; excluded from bulk ratios", events_per_append: 2,
    native_message_bytes: Array.from({ length: 16 }, (_, turn) => incrementalEvents(turn)).flat().reduce((n, event) => n + Buffer.byteLength(JSON.stringify(event.message)), 0),
    memory: memorySnapshot() };
  assert.deepEqual(manager.buildSessionContext().messages.slice(-2), incrementalEvents(15).map(event => event.message));
  await manager.close();
  return { name: "actual_omp_sdk", status: "PASS", source: { package: sdkName, version: installedPackage.version, module_sha256: moduleDigest,
      reference_ref: "v" + installedPackage.version, reference_url: `https://github.com/can1357/oh-my-pi/blob/v${installedPackage.version}/packages/coding-agent/src/session/session-manager.ts` },
    import_ms: importMs, ingest, warm, reopen, incremental, phase_memory: { import: importMemory, ingest: ingestMemory, warm: warmMemory, reopen: reopenMemory },
    stored_bytes: storedBytes, session_file: cliFixture,
    process_peak_rss_kib: peakRSS, processes: 1, oracle_passes: samples.length + data.queries.length,
    corpus: { events: data.events.length, text_bytes: data.textBytes, native_message_bytes: data.messageBytes } };
}

async function ompCLIWorker(config: Config): Promise<unknown> {
  assert(config.sessionFile, "The CLI baseline requires the SDK's persisted synthetic corpus");
  const data = corpus(config.bytes, config.queries);
  const version = Bun.spawnSync([config.ompBin, "--version"], { stdout: "pipe", stderr: "pipe" });
  assert.equal(version.exitCode, 0);
  assert.equal(version.stdout.toString().trim(), "omp/19.1.1");
  const file = join(config.root, "synthetic-corpus.jsonl");
  copyFileSync(config.sessionFile, file);
  const agentDirectory = join(config.root, "omp-config");
  mkdirSync(agentDirectory, { recursive: true, mode: 0o700 });
  // Static synthetic model metadata lets the real CLI restore the journal
  // without provider discovery. Its inert loopback URL has no model service.
  writeFileSync(join(agentDirectory, "models.yml"), "providers:\n  benchmark:\n    api: openai-completions\n    baseUrl: http://127.0.0.1:9/v1\n    apiKey: benchmark-unused\n    models:\n      - id: local-no-model\n        name: Local storage fixture\n        reasoning: false\n        input: [text]\n        contextWindow: 4000000\n        maxTokens: 1\n        cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 }\n", { mode: 0o600 });
  const started = millis(), initialCPU = cpuMillis();
  const child = ownChild(Bun.spawn([config.ompBin, "--mode", "rpc", "--resume", file, "--session-dir", config.root,
    "--no-tools", "--no-extensions", "--no-skills", "--no-rules", "--no-context-files", "--no-title", "--no-lsp", "--no-ui", "--offline"], {
    cwd: config.root, env: { PATH: process.env.PATH ?? "", PI_CODING_AGENT_DIR: join(config.root, "omp-config"),
      XDG_CONFIG_HOME: join(config.root, "config"), XDG_CACHE_HOME: join(config.root, "cache"), XDG_STATE_HOME: join(config.root, "state") },
    stdin: "pipe", stdout: "pipe", stderr: "pipe",
  }));
  const pending = new Map<string, { resolve: (value: any) => void; reject: (reason: unknown) => void; timer: ReturnType<typeof setTimeout> }>();
  void child.exited.then(code => {
    for (const waiting of pending.values()) { clearTimeout(waiting.timer); waiting.reject(new Error(`Compiled OMP exited with ${code} before its RPC response`)); }
    pending.clear();
  });
  let sequence = 0, protocolError: Error | undefined;
  const observedFrames: unknown[] = [];
  const stderr = new Response(child.stderr).text();
  const reader = (async () => {
    const decoder = new TextDecoder();
    let buffer = "";
    for await (const chunk of child.stdout) {
      buffer += decoder.decode(chunk, { stream: true });
      let end: number;
      while ((end = buffer.indexOf("\n")) >= 0) {
        const line = buffer.slice(0, end); buffer = buffer.slice(end + 1);
        if (!line.trim()) continue;
        let frame: any;
        try { frame = JSON.parse(line); } catch { throw new Error("Compiled OMP emitted a non-JSON RPC frame"); }
        if (observedFrames.length < 12) observedFrames.push({ type: frame.type, id: frame.id, command: frame.command });
        if (frame.type === "agent_start" || frame.type === "turn_start" || frame.type === "tool_execution_start") {
          throw new Error("Read-only baseline unexpectedly began an agent turn");
        }
        const waiting = pending.get(frame.id);
        if (frame.type === "response" && waiting) {
          clearTimeout(waiting.timer); pending.delete(frame.id);
          if (frame.success === false) waiting.reject(new Error(JSON.stringify(frame)));
          else waiting.resolve(frame.data);
        }
      }
    }
  })().catch((error: Error) => {
    protocolError = error;
    child.kill("SIGTERM");
    for (const waiting of pending.values()) { clearTimeout(waiting.timer); waiting.reject(error); }
    pending.clear();
  });
  const command = (type: "get_state" | "get_messages" | "get_messages_page", fields: Record<string, unknown> = {}): Promise<any> => {
    if (protocolError) throw protocolError;
    const id = `benchmark-${++sequence}`;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => { pending.delete(id); reject(new Error(`Read-only OMP RPC ${type} timed out`)); }, 20_000);
      pending.set(id, { resolve, reject, timer });
      child.stdin.write(JSON.stringify({ id, type, ...fields }) + "\n");
      child.stdin.flush();
    });
  };
  async function materializeMessages(): Promise<{ messages: unknown[]; pages: number }> {
    const messages: unknown[] = [];
    const cursors = new Set<string>();
    let cursor: string | undefined, pages = 0;
    do {
      const page = await command("get_messages_page", { limit: 256, ...(cursor ? { cursor } : {}) });
      assert(Array.isArray(page.messages), "Invalid current OMP paged messages");
      messages.push(...page.messages); cursor = page.nextCursor; pages++;
      if (cursor) {
        assert(!cursors.has(cursor), "OMP paging did not make progress");
        cursors.add(cursor);
      }
      assert(pages <= data.events.length + 1, "OMP paging exceeded the corpus bound");
    } while (cursor);
    return { messages, pages };
  }
  try {
    await command("get_state");
    const startup = { wall_ms: millis() - started, cpu_ms: cpuMillis() - initialCPU + processStats(child.pid).cpu_ms };
    const startupMemory = memorySnapshot(child.pid);
    const pageStart = millis(), pageCPU = cpuMillis() + processStats(child.pid).cpu_ms;
    const recovered = await materializeMessages();
    const recoveredJSON = JSON.stringify(recovered.messages);
    for (const query of data.queries) oracle(recoveredJSON, query);
    const reopen = { wall_ms: millis() - pageStart, cpu_ms: cpuMillis() + processStats(child.pid).cpu_ms - pageCPU, count: data.queries.length, pages: recovered.pages, output_bytes: Buffer.byteLength(recoveredJSON) };
    const reopenMemory = memorySnapshot(child.pid);
    const samples: number[] = [];
    let outputBytes = 0, rpcPages = 0;
    const queryCPU = cpuMillis() + processStats(child.pid).cpu_ms;
    for (let round = 0; round < config.rounds; round++) for (const query of data.queries) {
      const before = millis();
      // Current OMP limits whole get_messages responses. Its official paged
      // RPC keeps this benchmark valid above that transport limit.
      const response = await materializeMessages();
      rpcPages += response.pages;
      const serialized = JSON.stringify(response.messages);
      oracle(serialized, query); outputBytes += Buffer.byteLength(serialized); samples.push(millis() - before);
    }
    const stats = processStats(child.pid);
    const warm = { ...summary(samples, cpuMillis() + stats.cpu_ms - queryCPU, outputBytes), method: "get_messages_page full materialization", rpc_pages: rpcPages };
    // Provenance hashing reads a large executable; keep that bookkeeping out
    // of context-assembly RSS measurements just as it is out of their timings.
    const warmMemory = memorySnapshot(child.pid), clientPeak = process.resourceUsage().maxRSS;
    const binaryDigest = sha(readFileSync(config.ompBin));
    return { name: "actual_omp_cli_rpc", status: "PASS", source: { version: "19.1.1", binary_sha256: binaryDigest, reference_commit: sourceCommit },
      startup, ingest: "NOT_RUN; temporary corpus was created by the separately measured SDK", warm, reopen,
      phase_memory: { startup: startupMemory, reopen: reopenMemory, warm: warmMemory },
      process_peak_rss_kib: clientPeak + stats.peak_rss_kib,
      peak_rss_method: "sum of client and CLI process peaks (conservative, not synchronized)",
      client_peak_rss_kib: clientPeak, server_peak_rss_kib: stats.peak_rss_kib, processes: 2,
      oracle_passes: samples.length + data.queries.length,
      corpus: { events: data.events.length, text_bytes: data.textBytes, native_message_bytes: data.messageBytes } };
  } catch (error) {
    child.kill("SIGTERM"); await child.exited;
    throw new Error(`${String(error)}\nRPC frames: ${JSON.stringify(observedFrames)}\n${(await stderr).slice(0, 2000)}`);
  } finally {
    for (const waiting of pending.values()) clearTimeout(waiting.timer);
    child.stdin.end(); child.kill("SIGTERM"); await child.exited; await reader;
    const diagnostics = await stderr;
    if (protocolError) throw new Error(`${protocolError.message}\n${diagnostics.slice(0, 1200)}`);
  }
}

async function localWorker(config: Config): Promise<unknown> {
  const data = corpus(config.bytes, config.queries);
  const state = join(config.root, "state");
  mkdirSync(state, { recursive: true, mode: 0o700 });
  const forbiddenDriver = join(config.root, "forbidden-driver.ts");
  writeFileSync(forbiddenDriver, `throw new Error("Benchmark forbids any browser or model dispatch");\n`, { mode: 0o600 });
  let processCPU = 0, serverPeak = 0;
  let server: Bun.Subprocess<"ignore", "pipe", "pipe"> | undefined;
  let baseURL = "";
  async function startServer(): Promise<void> {
    const reservation = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch: () => new Response() });
    const port = reservation.port;
    reservation.stop(true);
    server = ownChild(Bun.spawn([config.gatewayBin, "--port", String(port)], {
      cwd: config.root, env: { PATH: process.env.PATH ?? "", XDG_STATE_HOME: state,
        API_KEY: apiKey, GEMINATION_DRIVER_BUN: process.execPath, GEMINATION_DRIVER_PATH: forbiddenDriver,
        GEMINATION_ASIDE_BIN: forbiddenDriver, GEMINATION_ASIDE_PROFILE: "benchmark-unused",
        GEMINATION_GOOGLE_ACCOUNT: "benchmark@example.invalid", GEMINATION_MIN_SEND_INTERVAL: "0s" },
      stdin: "ignore", stdout: "pipe", stderr: "pipe",
    }));
    baseURL = `http://127.0.0.1:${port}`;
    for (let i = 0; i < 100; i++) {
      if (server.exitCode !== null) throw new Error(`Gateway exited: ${await new Response(server.stderr).text()}`);
      try { if ((await fetch(baseURL + "/", { signal: AbortSignal.timeout(500) })).ok) return; } catch {}
      await Bun.sleep(20);
    }
    throw new Error("Gateway did not become ready");
  }
  async function stopServer(): Promise<void> {
    if (!server) return;
    const stats = processStats(server.pid);
    processCPU += stats.cpu_ms;
    serverPeak = Math.max(serverPeak, stats.peak_rss_kib);
    server.kill("SIGTERM");
    await server.exited;
    server = undefined;
  }
  async function request(path: string, body?: unknown): Promise<any> {
    assert(path.startsWith("/v1/memory/sessions/"), "Benchmark may only call memory routes");
    const response = await fetch(baseURL + path, { method: body === undefined ? "GET" : "POST",
      headers: { Authorization: `Bearer ${apiKey}`, "Content-Type": "application/json" },
      body: body === undefined ? undefined : JSON.stringify(body), signal: AbortSignal.timeout(30_000) });
    const text = await response.text();
    assert(response.ok, `Memory API ${path}: HTTP ${response.status} ${text.slice(0, 400)}`);
    return JSON.parse(text);
  }
  function combinedCPU(): number { return cpuMillis() + processCPU + (server ? processStats(server.pid).cpu_ms : 0); }
  try {
    await startServer();
    const startupMemory = memorySnapshot(server!.pid);
    const start = millis(), cpu = combinedCPU();
    for (let i = 0; i < data.events.length; i += 256) await request(`/v1/memory/sessions/${benchmarkSession}/events`, { events: data.events.slice(i, i + 256) });
    const ingest: Phase = { wall_ms: millis() - start, cpu_ms: combinedCPU() - cpu, count: data.events.length };
    const ingestMemory = memorySnapshot(server!.pid);
    // A retry is an immutable replay, and a sibling namespace must never leak.
    const replay = await request(`/v1/memory/sessions/${benchmarkSession}/events`, { events: data.events.slice(-1) });
    assert.equal(replay.appended, 0, "Retry appended duplicate native evidence");
    await request("/v1/memory/sessions/bench-sibling/events", { events: [{ id: "sibling-event", message: { role: "user", content: "SIBLING_SESSION_SECRET " + data.queries[0].query }, source_refs: [] }] });
    const samples: number[] = [];
    let outputBytes = 0;
    const queryCPU = combinedCPU();
    for (let round = 0; round < config.rounds; round++) for (const query of data.queries) {
      const before = millis();
      const found = await request(`/v1/memory/sessions/${benchmarkSession}/search`, { query: query.query, max_bytes: 8192, limit: 8 });
      const serialized = JSON.stringify(found);
      oracle(serialized, query);
      outputBytes += Buffer.byteLength(serialized);
      samples.push(millis() - before);
    }
    const warm = summary(samples, combinedCPU() - queryCPU, outputBytes);
    const warmMemory = memorySnapshot(server!.pid);
    const hidden = await request(`/v1/memory/sessions/${benchmarkSession}/search`, { query: data.queries[0].query, max_bytes: 8192, limit: 8, allowed_event_ids: [] });
    assert(!JSON.stringify(hidden).includes(data.queries[0].expected), "Empty active branch filter exposed evidence");
    // Check original native messages, including an assistant/tool-result pair,
    // through the public source endpoint rather than only accepting snippets.
    for (const index of [6, 7]) {
      const original = await request(`/v1/memory/sessions/${benchmarkSession}/events/${data.events[index].id}`);
      const event = original.event ?? original;
      assert.deepEqual(event.message, data.events[index].message, "Raw native tool message changed");
    }
    await stopServer();
    await startServer();
    const reopenStart = millis(), reopenCPU = combinedCPU();
    for (const query of data.queries) oracle(JSON.stringify(await request(`/v1/memory/sessions/${benchmarkSession}/search`, { query: query.query, max_bytes: 8192, limit: 8 })), query);
    const reopen: Phase = { wall_ms: millis() - reopenStart, cpu_ms: combinedCPU() - reopenCPU, count: data.queries.length };
    const stats = processStats(server!.pid);
    serverPeak = Math.max(serverPeak, stats.peak_rss_kib);
    const reopenMemory = memorySnapshot(server!.pid), storedBytes = directoryBytes(state), clientPeak = process.resourceUsage().maxRSS;
    const incrementalSamples: number[] = [];
    const incrementalCPU = combinedCPU();
    for (let turn = 0; turn < 16; turn++) {
      const events = incrementalEvents(turn), before = millis();
      const appended = await request(`/v1/memory/sessions/${benchmarkSession}/events`, { events });
      assert.equal(appended.appended, 2);
      incrementalSamples.push(millis() - before);
    }
    const incremental = { ...summary(incrementalSamples, combinedCPU() - incrementalCPU, 0),
      scope: "16 two-message appends after the bulk corpus; excluded from bulk ratios", events_per_append: 2,
      native_message_bytes: Array.from({ length: 16 }, (_, turn) => incrementalEvents(turn)).flat().reduce((n, event) => n + Buffer.byteLength(JSON.stringify(event.message)), 0),
      memory: memorySnapshot(server!.pid) };
    for (const event of incrementalEvents(15)) {
      const saved = await request(`/v1/memory/sessions/${benchmarkSession}/events/${event.id}`);
      assert.deepEqual((saved.event ?? saved).message, event.message);
    }
    const incrementalReplay = await request(`/v1/memory/sessions/${benchmarkSession}/events`, { events: incrementalEvents(15) });
    assert.equal(incrementalReplay.appended, 0);
    return { name: "gemination_memory_http", status: "PASS", ingest, warm, reopen, incremental, stored_bytes: storedBytes,
      phase_memory: { startup: startupMemory, ingest: ingestMemory, warm: warmMemory, reopen: reopenMemory },
      process_peak_rss_kib: clientPeak + serverPeak,
      peak_rss_method: "sum of client and server process peaks (conservative, not synchronized)",
      client_peak_rss_kib: clientPeak, server_peak_rss_kib: serverPeak, processes: 2,
      oracle_passes: samples.length + data.queries.length,
      corpus: { events: data.events.length, text_bytes: data.textBytes, native_message_bytes: data.messageBytes } };
  } finally { await stopServer(); }
}

async function main(): Promise<void> {
  for (const signal of ["SIGTERM", "SIGINT"] as const) process.once(signal, () => {
    for (const child of ownedChildren) child.kill("SIGTERM");
    process.exit(signal === "SIGTERM" ? 143 : 130);
  });
  const worker = argument("--worker");
  if (worker) {
    const config: Config = JSON.parse(readFileSync(argument("--config")!, "utf8"));
    assert(["omp", "omp-cli", "local"].includes(worker), "Unknown benchmark worker");
    const result = worker === "omp" ? await ompWorker(config) : worker === "omp-cli" ? await ompCLIWorker(config) : await localWorker(config);
    console.log(JSON.stringify(result));
    return;
  }
  const gatewayBin = resolve(argument("--gateway-bin", "")!);
  const ompRoot = resolve(argument("--omp-root", "/home/ubuntu/.bun/install/global")!);
  const ompBin = resolve(argument("--omp-bin", "/usr/local/bin/omp")!);
  const expectedSDKVersion = argument("--omp-sdk-version", "18.20.0")!;
  assert(argument("--gateway-bin") && statSync(gatewayBin).isFile(), "Provide an existing --gateway-bin; this benchmark never builds or installs dependencies");
  const bytes = numberArgument("--bytes", 8 << 20, 64 << 10, 64 << 20);
  const queries = numberArgument("--queries", 32, 4, 256);
  const rounds = numberArgument("--rounds", 3, 1, 20);
  const order = argument("--order", "sdk-first");
  assert(order === "sdk-first" || order === "local-first", "--order must be sdk-first or local-first");
  const kinds = order === "local-first" ? ["local", "omp", "omp-cli"] : ["omp", "omp-cli", "local"];
  const gatewayDigest = await fileDigest(gatewayBin);
  const manifestPath = argument("--provenance", gatewayBin + ".provenance.json")!;
  const buildManifest = existsSync(manifestPath) ? JSON.parse(readFileSync(manifestPath, "utf8")) : { status: "NOT_CAPTURED" };
  if (buildManifest.gateway_binary_sha256) assert.equal(buildManifest.gateway_binary_sha256, gatewayDigest, "Gateway binary does not match its build manifest");
  const gitHead = Bun.spawnSync(["git", "rev-parse", "HEAD"], { stdout: "pipe", stderr: "pipe" });
  const gitDirty = Bun.spawnSync(["git", "status", "--porcelain"], { stdout: "pipe", stderr: "pipe" });
  assert.equal(gitHead.exitCode, 0); assert.equal(gitDirty.exitCode, 0);
  const provenance = { base_commit: gitHead.stdout.toString().trim(), working_tree_dirty: gitDirty.stdout.byteLength > 0,
    gateway_binary_sha256: gatewayDigest, benchmark_script_sha256: sha(readFileSync(fileURLToPath(import.meta.url))), build_manifest: buildManifest };
  const temp = mkdtempSync(join(process.cwd(), ".gemination-test-memory-bench-"));
  try {
    const results: any[] = [];
    const tokenCorpus = corpus(bytes, queries);
    const tokenFile = join(temp, "synthetic-text-only.txt");
    writeFileSync(tokenFile, tokenCorpus.events.map(event => messageText(event.message)).join("\n"), { mode: 0o600 });
    const tokenCount = Bun.spawnSync([ompBin, "toks", tokenFile, "--json"], { stdout: "pipe", stderr: "pipe", timeout: 60_000 });
    assert.equal(tokenCount.exitCode, 0, "Embedded offline tokenizer failed; token-size evidence is unavailable");
    const tokenizerResult = JSON.parse(tokenCount.stdout.toString());
    for (const kind of kinds) {
      const root = join(temp, kind);
      mkdirSync(root, { recursive: true, mode: 0o700 });
      const configPath = join(root, "config.json");
      writeFileSync(configPath, JSON.stringify({ gatewayBin, ompRoot, ompBin, expectedSDKVersion, sessionFile: results.find(result => result.name === "actual_omp_sdk")?.session_file, bytes, queries, rounds, root }), { mode: 0o600 });
      const child = ownChild(Bun.spawn([process.execPath, "--no-env-file", fileURLToPath(import.meta.url), "--worker", kind, "--config", configPath], {
        cwd: process.cwd(), env: { PATH: process.env.PATH ?? "", PI_CODING_AGENT_DIR: join(root, "omp-config"),
          XDG_CONFIG_HOME: join(root, "config"), XDG_CACHE_HOME: join(root, "cache"), XDG_STATE_HOME: join(root, "state") },
        stdout: "pipe", stderr: "pipe",
      }));
      const timeout = setTimeout(() => child.kill("SIGTERM"), 120_000);
      const [stdout, stderr, code] = await Promise.all([new Response(child.stdout).text(), new Response(child.stderr).text(), child.exited]);
      clearTimeout(timeout);
      assert.equal(code, 0, `${kind} benchmark failed; performance is invalid:\n${stderr}\n${stdout}`);
      results.push(JSON.parse(stdout.trim()));
    }
    const omp = results.find(result => result.name === "actual_omp_sdk");
    const cli = results.find(result => result.name === "actual_omp_cli_rpc");
    const local = results.find(result => result.name === "gemination_memory_http");
    assert.deepEqual(omp.corpus, local.corpus, "Different completed corpus work");
    assert.deepEqual(omp.corpus, cli.corpus, "Compiled CLI used a different corpus");
    assert.equal(omp.oracle_passes, local.oracle_passes, "Different query oracle work");
    assert.equal(omp.oracle_passes, cli.oracle_passes, "Compiled CLI completed different oracle work");
    assert.equal(omp.incremental.native_message_bytes, local.incremental.native_message_bytes, "Different incremental append work");
    assert.equal(omp.incremental.count, local.incremental.count, "Different incremental append counts");
    delete omp.session_file;
    const report = {
      schema: "gemination.local-memory-benchmark.v1", status: "PASS", measured_at: new Date().toISOString(),
      scope: "local persistence and exact-evidence context assembly only; actual installed SDK 18.20.0 and compiled OMP 19.1.1 read-only RPC are separate baselines; no model or browser calls",
      full_model_task_parity: "NOT_RUN", full_omp_harness_performance: "NOT_RUN",
      provenance, execution_order: kinds,
      environment: { platform: platform(), arch: arch(), cpu: cpus()[0]?.model, cpu_count: cpus().length, bun: Bun.version },
      corpus: { ...omp.corpus, requested_text_bytes: bytes, native_messages_sha256: sha(JSON.stringify(tokenCorpus.events.map(event => event.message))),
        token_counts: tokenizerResult.encodings, token_count_scope: "text-only concatenation using actual OMP embedded offline tokenizers; Gemini tokenizer NOT_RUN", queries, rounds },
      limitations: ["Synthetic exact-evidence lookup workload; no semantic or end-task quality conclusion.",
        "OMP retains the full native context; Gemination adds an encrypted indexed archive and returns bounded excerpts.",
        "Warm latency includes output serialization and oracle checks; Gemination additionally includes loopback HTTP.",
        "Reopen is a storage-recovery check with warm OS page caches; methods and query counts are reported separately.",
        "RSS is process high-water data, including client/runtime overhead; local sums independent client/server peaks.",
        "Phase RSS snapshots separate ingestion and warm measurements; high-water values remain cumulative, not isolated phase peaks.",
        "The installed global SDK is 18.20.0; the compiled CLI is 19.1.1. Their results are not interchangeable.",
        "CLI warm queries materialize all pages through its public RPC; this includes transport overhead and is not its internal model-context assembly cost.",
        "Corpus padding is repetitive synthetic prose; storage compression ratios do not predict real-project ratios.",
        "SDK 18.20.0 documents OS-visible appends without fsync; Gemination commits encrypted archive/index/checkpoint with fsync. Ingestion compares different durability guarantees.",
        "The incremental supplement appends 16 pairs of short native text messages after bulk measurements; it is not a large-tool-result workload.",
        "Offline token counts cover corpus text, not provider-specific message wrappers or Gemini tokenization."],
      results: [omp, cli, local],
      ratios_local_over_sdk: { warm_wall: local.warm.wall_ms / omp.warm.wall_ms, warm_cpu: local.warm.cpu_ms / omp.warm.cpu_ms,
        ingest_wall: local.ingest.wall_ms / omp.ingest.wall_ms, process_peak_rss: local.process_peak_rss_kib / omp.process_peak_rss_kib,
        stored_bytes: local.stored_bytes / omp.stored_bytes, assembled_bytes: local.warm.output_bytes / omp.warm.output_bytes },
      ratios_local_over_cli_rpc: { warm_wall: local.warm.wall_ms / cli.warm.wall_ms, warm_cpu: local.warm.cpu_ms / cli.warm.cpu_ms,
        process_peak_rss: local.process_peak_rss_kib / cli.process_peak_rss_kib, assembled_bytes: local.warm.output_bytes / cli.warm.output_bytes },
    };
    const serialized = JSON.stringify(report, null, 2) + "\n";
    const output = argument("--output");
    if (output) { mkdirSync(dirname(resolve(output)), { recursive: true }); writeFileSync(resolve(output), serialized); }
    process.stdout.write(serialized);
  } finally { rmSync(temp, { recursive: true, force: true }); }
}

if (import.meta.main) await main();
