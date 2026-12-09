/**
 * Actual OMP 19.1.1 extension/native-session smoke. No prompts or model calls.
 * bun scripts/bench-local-memory-omp-smoke.ts --gateway-bin /absolute/gateway
 */
import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { corpus } from "./bench-local-memory";
import { renderOmpMemoryExtension } from "../src/omp-memory";

function argument(name: string, fallback?: string): string | undefined {
  const index = process.argv.indexOf(name);
  return index < 0 ? fallback : process.argv[index + 1];
}
const owned = new Set<{ kill(signal: "SIGTERM"): void }>();
for (const signal of ["SIGTERM", "SIGINT"] as const) process.once(signal, () => {
  for (const child of owned) child.kill("SIGTERM");
  process.exit(signal === "SIGTERM" ? 143 : 130);
});

async function main(): Promise<void> {
  const gatewayBin = resolve(argument("--gateway-bin", "")!);
  assert(argument("--gateway-bin") && existsSync(gatewayBin), "Provide an existing gateway binary");
  const ompBin = argument("--omp-bin", "/usr/local/bin/omp")!;
  const ompRoot = argument("--omp-root", "/home/ubuntu/.bun/install/global")!;
  const version = Bun.spawnSync([ompBin, "--version"], { stdout: "pipe", stderr: "pipe" });
  assert.equal(version.exitCode, 0);
  assert.equal(version.stdout.toString().trim(), "omp/19.1.1");
  const root = mkdtempSync(join(process.cwd(), ".gemination-test-memory-omp-smoke-"));
  const apiKey = "isolated-memory-smoke-only";
  let gateway: Bun.Subprocess<"ignore", "pipe", "pipe"> | undefined;
  try {
    const sdkPath = Bun.resolveSync("@oh-my-pi/pi-coding-agent/session/session-manager", ompRoot);
    const { SessionManager } = await import(sdkPath);
    const sessions = join(root, "sessions");
    mkdirSync(sessions, { recursive: true, mode: 0o700 });
    const manager = SessionManager.create(root, sessions);
    const fixture = corpus(64 << 10, 4);
    for (const event of fixture.events) {
      if (event.message.role === "assistant") event.message.provider = "gemination";
      manager.appendMessage(event.message);
    }
    await manager.flush();
    const sessionFile: string = manager.getSessionFile();
    const expected = {
      sessionID: manager.getSessionId(),
      messages: manager.getBranch().filter((entry: any) => entry.type === "message").map((entry: any) => ({ id: entry.id, message: entry.message })),
      queries: fixture.queries,
    };
    await manager.close();
    const forbidden = join(root, "forbidden-driver.ts");
    const invoked = join(root, "dispatch-was-invoked");
    writeFileSync(forbidden, `import { writeFileSync } from "node:fs"; writeFileSync(${JSON.stringify(invoked)}, "unexpected"); throw new Error("No model or browser dispatch is authorized");\n`, { mode: 0o600 });
    const reservation = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch: () => new Response() });
    const port = reservation.port;
    reservation.stop(true);
    const baseURL = `http://127.0.0.1:${port}`;
    gateway = Bun.spawn([gatewayBin, "--port", String(port)], {
      cwd: root, env: { PATH: process.env.PATH ?? "", API_KEY: apiKey, XDG_STATE_HOME: join(root, "gateway-state"),
        GEMINATION_DRIVER_BUN: process.execPath, GEMINATION_DRIVER_PATH: forbidden,
        GEMINATION_ASIDE_BIN: forbidden, GEMINATION_ASIDE_PROFILE: "fixture",
        GEMINATION_GOOGLE_ACCOUNT: "fixture@example.invalid", GEMINATION_MIN_SEND_INTERVAL: "0s" },
      stdin: "ignore", stdout: "pipe", stderr: "pipe",
    });
    owned.add(gateway);
    const gatewayOut = new Response(gateway.stdout).text();
    const gatewayErr = new Response(gateway.stderr).text();
    let ready = false;
    for (let i = 0; i < 100; i++) {
      assert.equal(gateway.exitCode, null, "Gateway terminated before ready");
      try { ready = (await fetch(baseURL + "/", { signal: AbortSignal.timeout(200) })).ok; } catch {}
      if (ready) break;
      await Bun.sleep(20);
    }
    assert(ready, "Local gateway did not start");
    const companion = join(root, "gemination-memory.js");
    writeFileSync(companion, renderOmpMemoryExtension(baseURL + "/v1"), { mode: 0o600 });
    const wrapper = join(root, "fixture-extension.js");
    const wrapperSource = `
import assert from "node:assert/strict";
import activate from "./gemination-memory.js";
const expected = ${JSON.stringify(expected)};
export default async function (pi) {
  const registered = new Map();
  const hooks = new Map();
  const proxy = new Proxy(pi, { get(target, property) {
    if (property === "registerTool") return tool => { registered.set(tool.name, tool); return target.registerTool(tool); };
    if (property === "on") return (name, handler) => { hooks.set(name, handler); return target.on(name, handler); };
    const value = Reflect.get(target, property);
    return typeof value === "function" ? value.bind(target) : value;
  } });
  await activate(proxy);
  pi.on("session_start", async (_event, ctx) => {
    try {
      const names = [...registered.keys()].sort();
      assert.equal(names.length, 4);
      const publicNames = new Set(pi.getAllTools().map(tool => tool.name));
      for (const name of names) assert(publicNames.has(name), "Tool absent from actual OMP registry: " + name);
      assert.equal(ctx.sessionManager.getSessionId(), expected.sessionID);
      for (const source of expected.messages) assert.deepEqual(ctx.sessionManager.getEntry(source.id).message, source.message);
      const knownIDs = new Set(expected.messages.map(source => source.id));
      const nativeSources = ctx.sessionManager.getBranch().filter(entry => entry.type === "message" && ["user", "assistant", "toolResult"].includes(entry.message?.role));
      const extraSources = nativeSources.filter(entry => !knownIDs.has(entry.id));
      const invoke = async (name, id, params) => {
        const result = await registered.get(name).execute(id, params, undefined, undefined, ctx);
        assert(!result.isError, JSON.stringify(result));
        return result;
      };
      const saved = await invoke("gemination_memory_sync", "fixture-sync", { max_batches: 4 });
      assert.equal(saved.details.pending_events, 0);
      let evidenceChecks = 0;
      for (const query of expected.queries) {
        const result = await invoke("gemination_memory_search", "fixture-search", { query: query.query });
        assert(JSON.stringify(result.details).includes(query.expected));
        assert.equal(result.details.coverage.complete, true);
        evidenceChecks++;
      }
      for (const index of [6, 7]) {
        const result = await invoke("gemination_memory_read", "fixture-read", { id: expected.messages[index].id });
        const text = result.content[0].text;
        assert.deepEqual(JSON.parse(text.slice(text.indexOf("\\n") + 1)), expected.messages[index].message);
        evidenceChecks++;
      }
      await hooks.get("before_agent_start")({ prompt: expected.queries[0].query }, ctx);
      const nativeMessages = expected.messages.map(source => source.message);
      const first = await hooks.get("context")({ messages: nativeMessages }, ctx);
      const next = await hooks.get("context")({ messages: nativeMessages }, ctx);
      assert.equal(first.messages.length, nativeMessages.length + 1);
      assert.deepEqual(first, next);
      assert.equal(first.messages[0].content, nativeMessages[0].content);
      evidenceChecks++;
      const note = await invoke("gemination_memory_remember", "fixture-permanent-note", { text: "FIXTURE_NOTE_8ba1: preserve this explicit native note across restart." });
      assert.equal(ctx.sessionManager.getEntry(note.details.id).data.message.content, "FIXTURE_NOTE_8ba1: preserve this explicit native note across restart.");
      const noteResult = await invoke("gemination_memory_search", "fixture-note-search", { query: "FIXTURE_NOTE_8ba1" });
      assert(JSON.stringify(noteResult.details).includes("preserve this explicit native note across restart"));
      const archivedSourceCount = ctx.sessionManager.getBranch().filter(entry =>
        entry.type === "message" && ["user", "assistant", "toolResult"].includes(entry.message?.role) ||
        entry.type === "custom" && entry.customType === "com.gemination.memory.note.v1").length;
      evidenceChecks++;
      process.stderr.write("GEMINATION_MEMORY_SMOKE " + JSON.stringify({ status: "PASS", tools: names,
        native_messages: nativeSources.length, fixture_messages: expected.messages.length,
        runtime_added_messages: extraSources.map(entry => ({ role: entry.message.role, content: JSON.stringify(entry.message.content).slice(0, 300) })),
        appended: saved.details.appended, replayed: saved.details.replayed, archived_source_count: archivedSourceCount,
        note: { id: note.details.id, appended: note.details.appended, replayed: note.details.replayed },
        evidence_checks: evidenceChecks, native_source_ids: true, frozen_context: true }) + "\\n");
    } catch (error) {
      process.stderr.write("GEMINATION_MEMORY_SMOKE " + JSON.stringify({ status: "FAIL", error: String(error), stack: error?.stack }) + "\\n");
    }
  });
}
`;
    writeFileSync(wrapper, wrapperSource, { mode: 0o600 });
    const agentDirectory = join(root, "omp-config");
    mkdirSync(agentDirectory, { recursive: true, mode: 0o700 });
    writeFileSync(join(agentDirectory, "models.yml"), "providers:\n  gemination:\n    api: openai-completions\n    baseUrl: http://127.0.0.1:9/v1\n    apiKey: fixture-unused\n    models:\n      - id: local-no-model\n        name: Local storage fixture\n        reasoning: false\n        input: [text]\n        contextWindow: 4000000\n        maxTokens: 1\n        cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 }\n", { mode: 0o600 });

    async function run(): Promise<any> {
      const child = Bun.spawn([ompBin, "--mode", "rpc", "--resume", sessionFile, "--session-dir", sessions,
        "--no-tools", "--no-extensions", "--extension", wrapper, "--no-skills", "--no-rules", "--no-context-files",
        "--no-title", "--no-lsp", "--no-ui", "--offline"], {
        cwd: root, env: { PATH: process.env.PATH ?? "", GEMINATION_PROVIDER_API_KEY: apiKey,
          PI_CODING_AGENT_DIR: agentDirectory, XDG_CONFIG_HOME: join(root, "config"), XDG_CACHE_HOME: join(root, "cache"), XDG_STATE_HOME: join(root, "state") },
        stdin: "pipe", stdout: "pipe", stderr: "pipe",
      });
      owned.add(child);
      let resolveResult!: (result: any) => void, rejectResult!: (error: unknown) => void;
      const result = new Promise<any>((resolve, reject) => { resolveResult = resolve; rejectResult = reject; });
      const timeout = setTimeout(() => rejectResult(new Error("Actual OMP extension smoke timed out")), 30_000);
      let diagnostics = "";
      const out = (async () => {
        let buffer = "";
        const decoder = new TextDecoder();
        for await (const chunk of child.stdout) {
          buffer += decoder.decode(chunk, { stream: true });
          let end: number;
          while ((end = buffer.indexOf("\n")) >= 0) {
            const line = buffer.slice(0, end); buffer = buffer.slice(end + 1);
            if (!line.trim()) continue;
            const frame = JSON.parse(line);
            if (["agent_start", "turn_start", "tool_execution_start"].includes(frame.type)) throw new Error("Read-only smoke started an agent turn");
          }
        }
      })().catch(rejectResult);
      const err = (async () => {
        let buffer = "";
        const decoder = new TextDecoder();
        for await (const chunk of child.stderr) {
          buffer += decoder.decode(chunk, { stream: true });
          let end: number;
          while ((end = buffer.indexOf("\n")) >= 0) {
            const line = buffer.slice(0, end); buffer = buffer.slice(end + 1);
            if (line.startsWith("GEMINATION_MEMORY_SMOKE ")) resolveResult(JSON.parse(line.slice("GEMINATION_MEMORY_SMOKE ".length)));
            else if (diagnostics.length < 4000) diagnostics += line + "\n";
          }
        }
      })().catch(rejectResult);
      void child.exited.then(code => rejectResult(new Error("OMP exited before smoke result: " + code + "\n" + diagnostics)));
      try {
        child.stdin.write(JSON.stringify({ id: "fixture-state", type: "get_state" }) + "\n");
        child.stdin.flush();
        const checked = await result;
        assert.equal(checked.status, "PASS", JSON.stringify(checked));
        return checked;
      } catch (error) { throw new Error(String(error) + "\n" + diagnostics); }
      finally {
        clearTimeout(timeout); child.stdin.end(); child.kill("SIGTERM");
        await child.exited; await out; await err; owned.delete(child);
      }
    }
    const first = await run();
    const resumed = await run();
    assert.equal(first.appended, expected.messages.length);
    assert.equal(resumed.appended, resumed.archived_source_count - first.archived_source_count,
      "Restart append count differs from newly added native runtime entries: " + JSON.stringify({ first, resumed }));
    assert.equal(first.note.id, resumed.note.id, "Restart assigned a new native note ID");
    assert.equal(first.note.appended, 1);
    assert.equal(resumed.note.appended, 0);
    delete first.note.id; delete resumed.note.id;
    assert(!existsSync(invoked), "A browser/model driver was invoked");
    const status = await fetch(baseURL + "/v1/memory/sessions/omp-" + expected.sessionID, { headers: { Authorization: "Bearer " + apiKey } }).then(response => response.json()) as any;
    assert.equal(status.event_count ?? status.events, resumed.archived_source_count);
    const report = { schema: "gemination.local-memory-omp-smoke.v1", status: "PASS", runtime: "actual compiled OMP 19.1.1",
      fixture_writer: "actual installed OMP SDK 18.20.0", model_calls: 0, browser_calls: 0, first, resumed };
    console.log(JSON.stringify(report, null, 2));
    gateway.kill("SIGTERM"); await gateway.exited; owned.delete(gateway); gateway = undefined;
    await gatewayOut; await gatewayErr;
  } finally {
    if (gateway) { gateway.kill("SIGTERM"); await gateway.exited; owned.delete(gateway); }
    rmSync(root, { recursive: true, force: true });
  }
}
if (import.meta.main) await main();
