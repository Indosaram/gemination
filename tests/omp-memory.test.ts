import { afterEach, describe, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { z } from "zod";
import { ompMemorySource, renderOmpMemoryExtension } from "../src/omp-memory";

type Value = Record<string, any>;
type Entry = { id: string; parentId: string | null; type: string; message?: Value; customType?: string; data?: Value };
const key = "local-memory-fixture-key";
const servers: Array<ReturnType<typeof Bun.serve>> = [];
afterEach(() => { for (const server of servers.splice(0)) server.stop(true); });

function deferred() {
  let resolve!: () => void;
  const promise = new Promise<void>(done => { resolve = done; });
  return { promise, resolve };
}

async function fixture(options: { supported?: boolean; discoveryStatus?: number; baseUrl?: string } = {}) {
  const databases = new Map<string, Map<string, Value>>();
  const requests: Value[] = [];
  const controls = { loseAppend: 0, busyAppend: 0, duplicateHits: 1, rejectEventIds: new Set<string>(), badReceipt: false, holdAppend: undefined as ReturnType<typeof deferred> | undefined,
    holdSearch: undefined as ReturnType<typeof deferred> | undefined, holdRead: undefined as ReturnType<typeof deferred> | undefined,
    appendStarted: deferred(), searchStarted: deferred(), readStarted: deferred() };
  const server = Bun.serve({ hostname: "127.0.0.1", port: 0, async fetch(request) {
    const url = new URL(request.url);
    if (url.pathname === "/v1/capabilities") {
      if (options.discoveryStatus) return new Response(null, { status: options.discoveryStatus });
      return Response.json({ object: "gemination.capabilities", local_memory: { supported: options.supported ?? true, version: 1, local: true } });
    }
    const path = /^\/v1\/memory\/sessions\/([^/]+)(.*)$/.exec(url.pathname);
    if (!path) return new Response(null, { status: 404 });
    const sessionId = decodeURIComponent(path[1]!);
    const storeKey = request.headers.get("authorization") + ":" + sessionId;
    let database = databases.get(storeKey);
    if (!database) { database = new Map(); databases.set(storeKey, database); }
    const body = request.method === "POST" ? await request.json() as Value : undefined;
    requests.push({ method: request.method, sessionId, path: path[2], body, search: url.search });
    if (path[2] === "/events" && body) {
      if (controls.busyAppend-- > 0) return Response.json({ error: { code: "memory_busy" } }, { status: 409 });
      let appended = 0;
      let replayed = 0;
      for (const event of body.events) {
        if (controls.rejectEventIds.has(event.id)) return Response.json({ error: { code: "memory_invalid" } }, { status: 400 });
        const existing = database.get(event.id);
        if (existing && (JSON.stringify(existing.message) !== JSON.stringify(event.message) || JSON.stringify(existing.source_refs) !== JSON.stringify(event.source_refs))) {
          return Response.json({ error: { code: "memory_event_conflict" } }, { status: 409 });
        }
      }
      for (const event of body.events) {
        if (database.has(event.id)) {
          replayed++;
        } else {
          database.set(event.id, { ...event, sequence: database.size + 1 });
          appended++;
        }
      }
      controls.appendStarted.resolve();
      if (controls.holdAppend) await controls.holdAppend.promise;
      if (controls.loseAppend-- > 0) return new Response(null, { status: 503 });
      return Response.json({ object: "gemination.memory.append", committed_sequence: database.size,
        appended: controls.badReceipt ? 0 : appended, replayed });
    }
    if (path[2] === "/search" && body) {
      const allowed = body.allowed_event_ids === undefined ? undefined : new Set(body.allowed_event_ids);
      const hits = [...database.values()].filter(event => (!allowed || allowed.has(event.id)) &&
        JSON.stringify(event.message).includes(body.query)).slice(0, body.limit ?? 8).map(event => ({
        id: event.id, sequence: event.sequence, role: event.message.role, excerpt: JSON.stringify(event.message),
        field: typeof event.message.content === "string" ? "content" : "content[0].text",
        tool_call_id: event.message.toolCallId,
        tool_call_ids: event.message.role === "assistant" && Array.isArray(event.message.content)
          ? event.message.content.filter((part: Value) => part.type === "toolCall").map((part: Value) => part.id) : undefined,
        start_byte: 0, end_byte: Buffer.byteLength(JSON.stringify(event.message)), source_refs: event.source_refs,
      })).flatMap(hit => Array.from({ length: controls.duplicateHits }, () => hit)).slice(0, body.limit ?? 8);
      controls.searchStarted.resolve();
      if (controls.holdSearch) await controls.holdSearch.promise;
      return Response.json({ object: "gemination.memory.search", committed_sequence: database.size, hits, truncated: false });
    }
    if (path[2]!.startsWith("/events/")) {
      const event = database.get(decodeURIComponent(path[2]!.slice("/events/".length)));
      if (!event) return new Response(null, { status: 404 });
      const raw = Buffer.from(JSON.stringify(event.message));
      const start = Number(url.searchParams.get("start_byte") ?? 0);
      const max = Number(url.searchParams.get("max_bytes") ?? raw.length);
      if (start > raw.length || start < raw.length && (raw[start]! & 0xc0) === 0x80) return new Response(null, { status: 400 });
      let end = Math.min(raw.length, start + max);
      while (end < raw.length && end > start && (raw[end]! & 0xc0) === 0x80) end--;
      controls.readStarted.resolve();
      if (controls.holdRead) await controls.holdRead.promise;
      return Response.json({ id: event.id, sequence: event.sequence, text: raw.subarray(start, end).toString(), format: "message_json",
        message_sha256: createHash("sha256").update(raw).digest("hex"),
        start_byte: start, end_byte: end, total_bytes: raw.length, truncated: end < raw.length, source_refs: event.source_refs });
    }
    return new Response(null, { status: 404 });
  } });
  servers.push(server);
  const handlers = new Map<string, Function>();
  const tools = new Map<string, Value>();
  const entries = new Map<string, Entry>();
  const warnings: string[] = [];
  const native = { id: "native-session-1", leaf: null as string | null, file: "/tmp/native-session.jsonl", branchReads: 0, entryReads: 0, receipts: 0 };
  const add = (id: string, message: Value) => {
    entries.set(id, { id, parentId: native.leaf, type: "message", message });
    native.leaf = id;
  };
  const manager = {
    getSessionId: () => native.id,
    getSessionFile: () => native.file,
    getLeafId: () => native.leaf,
    getEntry(id: string) { native.entryReads++; return entries.get(id); },
    getBranch() {
      native.branchReads++;
      const branch: Entry[] = [];
      let id = native.leaf;
      while (id) { const entry = entries.get(id)!; branch.push(entry); id = entry.parentId; }
      return branch.reverse();
    },
  };
  const ctx = { sessionManager: manager, model: { provider: "gemination" }, cwd: "/tmp/project" };
  const pi = {
    zod: z,
    on(name: string, handler: Function) { handlers.set(name, handler); },
    registerTool(tool: Value) { tools.set(tool.name, tool); },
    appendEntry(customType: string, data: Value) {
      const id = "custom-" + ++native.receipts;
      entries.set(id, { id, parentId: native.leaf, type: "custom", customType, data });
      native.leaf = id;
    },
    logger: { warn(message: string) { warnings.push(message); } },
  };
  const install = new Function("baseUrl", ompMemorySource + "\nreturn installOmpMemory;")(options.baseUrl ?? server.url.origin + "/v1") as (pi: Value, key: string) => Promise<void>;
  await install(pi, key);
  const emit = (name: string, event: Value = {}) => handlers.get(name)?.({ type: name, ...event }, ctx);
  const call = (name: string, params: Value = {}, callId = "call-" + name) => {
    const tool = tools.get(name)!;
    return tool.execute(callId, tool.parameters.parse(params), undefined, undefined, ctx);
  };
  const stored = (sessionId = "omp-" + native.id) => databases.get("Bearer " + key + ":" + sessionId) ?? new Map<string, Value>();
  const receipts = () => [...entries.values()].filter(entry => entry.customType === "com.gemination.memory.receipt.v1");
  return { server, requests, databases, controls, handlers, tools, entries, warnings, native, manager, ctx, pi, add, install, emit, call, stored, receipts };
}

describe("OMP local memory adapter", () => {
  test("captures exact native messages, tool IDs and stable source references through public APIs", async () => {
    const f = await fixture();
    f.add("u1", { role: "user", content: "목표를 기억해 😀", timestamp: 1 });
    f.add("a1", { role: "assistant", content: [{ type: "toolCall", id: "tool-1", name: "read", arguments: { path: "a.ts" } }], timestamp: 2 });
    f.add("t1", { role: "toolResult", toolCallId: "tool-1", toolName: "read", content: [{ type: "text", text: "원문 output" }], timestamp: 3 });
    await f.emit("agent_end");
    expect([...f.stored().keys()]).toEqual(["u1", "a1", "t1"]);
    for (const id of ["u1", "a1", "t1"]) {
      expect(f.stored().get(id)?.message).toEqual(f.entries.get(id)?.message);
      expect(f.stored().get(id)?.source_refs).toEqual([{ uri: "omp-session:native-session-1#" + id }]);
    }
    expect(f.receipts()).toHaveLength(1);
    expect(f.receipts()[0]?.data).toMatchObject({ through_entry_id: "t1", committed_sequence: 3, session_file: f.native.file });
    expect(JSON.stringify(f.receipts())).not.toContain(key);
    expect([...f.tools.keys()]).toEqual(["gemination_memory_search", "gemination_memory_read", "gemination_memory_remember", "gemination_memory_sync"]);
    expect(f.tools.get("gemination_memory_read")?.approval).toBe("read");
  });

  test("warm capture walks new entries while context hooks perform no history scan or HTTP call", async () => {
    const f = await fixture();
    for (let i = 0; i < 100; i++) f.add("m" + i, { role: "user", content: "topic " + i });
    await f.emit("agent_end");
    const fullScans = f.native.branchReads;
    f.add("new", { role: "assistant", content: [{ type: "text", text: "topic done" }] });
    const reads = f.native.entryReads;
    await f.emit("agent_end");
    expect(f.native.branchReads).toBe(fullScans);
    expect(f.native.entryReads - reads).toBeLessThan(6);
    expect(f.requests.filter(r => r.path === "/events").at(-1)?.body.events.map((event: Value) => event.id)).toEqual(["new"]);
    await f.emit("before_agent_start", { prompt: "topic" });
    const requestCount = f.requests.length;
    const entryReads = f.native.entryReads;
    const original = [{ role: "user", content: "initial goal", timestamp: 1 }, { role: "user", content: "topic", timestamp: 2 }];
    const copy = structuredClone(original);
    const first = await f.emit("context", { messages: original });
    const second = await f.emit("context", { messages: first.messages });
    expect(second).toEqual(first);
    expect(first.messages[0]).toEqual(original[0]);
    expect(first.messages.at(-1)).toEqual(original[1]);
    expect(first.messages[1].role).toBe("user");
    expect(original).toEqual(copy);
    expect(f.requests.length).toBe(requestCount);
    expect(f.native.entryReads).toBe(entryReads);
    expect(f.native.branchReads).toBe(fullScans);
  });

  test("lost append acknowledgement replays immutable IDs without advancing the native frontier", async () => {
    const f = await fixture();
    f.controls.loseAppend = 1;
    f.add("u1", { role: "user", content: "persist once" });
    await f.emit("agent_end");
    expect(f.stored().size).toBe(1);
    expect(f.receipts()).toHaveLength(0);
    f.native.file = "/tmp/moved-session.jsonl";
    await f.emit("agent_end");
    expect(f.stored().size).toBe(1);
    expect(f.receipts()).toHaveLength(1);
    const writes = f.requests.filter(r => r.path === "/events");
    expect(writes[1]?.body).toEqual(writes[0]?.body);
  });

  test("a native prune after a lost acknowledgement retries the frozen first payload and reports divergence", async () => {
    const f = await fixture();
    f.add("t1", { role: "toolResult", toolName: "read", toolCallId: "source-call", content: "original full output" });
    f.controls.loseAppend = 1;
    await f.emit("agent_end");
    f.entries.get("t1")!.message!.content = "[native output pruned]";
    await f.emit("agent_end");
    const writes = f.requests.filter(request => request.path === "/events");
    expect(writes[1]?.body).toEqual(writes[0]?.body);
    expect(f.stored().get("t1")?.message.content).toBe("original full output");
    expect(f.receipts()[0]?.data?.diverged[0]).toMatchObject({ id: "t1", status: "archived_differs_from_native" });
    const automatic = await f.call("gemination_memory_search", { query: "original" });
    expect(automatic.details.hits).toHaveLength(0);
    expect(automatic.details.coverage).toMatchObject({ pending_native_events: 0, diverged_native_events: 1, complete: false });
    const archived = await f.call("gemination_memory_search", { query: "original", branch_only: false });
    expect(archived.details.hits[0].source_version.status).toBe("archived_differs_from_native");
    const page = await f.call("gemination_memory_read", { id: "t1" });
    expect(page.content[0].text).toContain("original full output");
    expect(page.details.source_version.status).toBe("archived_differs_from_native");
  });

  test("restart after a lost acknowledgement preserves the original and advances beyond a changed native source", async () => {
    const f = await fixture();
    f.add("t1", { role: "toolResult", toolName: "read", toolCallId: "large-call", content: "original middle evidence" });
    f.controls.loseAppend = 1;
    await f.emit("agent_end");
    f.entries.get("t1")!.message!.content = "[native persistence truncated]";
    await f.install(f.pi, key);
    await f.emit("session_start");
    await f.emit("before_agent_start", { prompt: "original" });
    expect(f.requests.at(-1)?.body.allowed_event_ids).toEqual([]);
    f.add("u2", { role: "user", content: "new progress" });
    const synced = await f.call("gemination_memory_sync");
    expect(synced.isError).toBeUndefined();
    expect(synced.details).toMatchObject({ appended: 1, replayed: 0, pending_events: 0 });
    expect(synced.details.coverage).toMatchObject({ complete: false, diverged_native_events: 1 });
    expect(synced.details.diverged[0].archive_message_sha256).not.toBe(synced.details.diverged[0].native_message_sha256);
    expect(f.stored().get("t1")?.message.content).toBe("original middle evidence");
    expect(f.receipts()[0]?.data?.through_entry_id).toBe("u2");
    expect(f.requests.filter(request => request.path === "/events/t1").every(request => request.search === "?start_byte=0&max_bytes=256")).toBe(true);
    f.add("u3", { role: "user", content: "later progress" });
    await f.emit("agent_end");
    expect(f.stored().has("u3")).toBe(true);
    await f.install(f.pi, key);
    const historical = await f.call("gemination_memory_search", { query: "original", session_id: "omp-native-session-1" });
    expect(historical.details.hits[0].source_version.status).toBe("archived_differs_from_native");
    const current = await f.call("gemination_memory_search", { query: "progress" });
    expect(current.details.hits.map((hit: Value) => hit.id)).toEqual(["u2", "u3"]);
    expect(current.details.coverage.diverged_native_events).toBe(1);
  });

  test("native persistence changes after a successful receipt are detected only for selected search hits", async () => {
    const f = await fixture();
    f.add("t1", { role: "toolResult", toolName: "read", toolCallId: "full-call", content: "full archived original" });
    await f.emit("agent_end");
    expect(f.receipts()[0]?.data?.source_refs[0].message_sha256).toMatch(/^[a-f0-9]{64}$/);
    f.entries.get("t1")!.message!.content = "[native persisted excerpt]";
    await f.install(f.pi, key);
    await f.emit("before_agent_start", { prompt: "original" });
    const result = await f.emit("context", { messages: [{ role: "user", content: "original?" }] });
    expect(JSON.stringify(result)).not.toContain("full archived original");
    expect(JSON.stringify(result)).toContain('diverged_native_events\\\":1');
    const archived = await f.call("gemination_memory_search", { query: "original", branch_only: false });
    expect(archived.details.hits[0].source_version.status).toBe("archived_differs_from_native");
  });

  test("conflict reconciliation is bounded and later batches retain their original snapshots", async () => {
    const f = await fixture();
    for (let i = 0; i < 10; i++) f.add("m" + i, { role: "user", content: "archived original " + i });
    f.controls.loseAppend = 1;
    await f.emit("agent_end");
    for (let i = 0; i < 10; i++) f.entries.get("m" + i)!.message!.content = "native pruned " + i;
    await f.install(f.pi, key);
    const first = await f.call("gemination_memory_sync", { max_batches: 1 });
    expect(first.details).toMatchObject({ pending_events: 6, batches: 1 });
    expect(first.details.diverged).toHaveLength(4);
    for (let i = 4; i < 10; i++) f.entries.get("m" + i)!.message!.content = "native pruned again " + i;
    const remaining = await f.call("gemination_memory_sync");
    expect(remaining.details).toMatchObject({ pending_events: 0, batches: 2 });
    expect(remaining.details.coverage.diverged_native_events).toBe(10);
    for (let i = 0; i < 10; i++) expect(f.stored().get("m" + i)?.message.content).toBe("archived original " + i);
    const laterWrites = f.requests.filter(request => request.path === "/events" && request.body.events.some((event: Value) => event.id === "m4"));
    expect(laterWrites.at(-1)?.body.events.find((event: Value) => event.id === "m4").message.content).toBe("native pruned 4");
  });

  test("nonserializable and unsupported native events are isolated without blocking later sources", async () => {
    const f = await fixture();
    f.add("u1", { role: "user", content: "first source" });
    const cyclic: Value = { role: "user", content: "native custom metadata" };
    cyclic.details = cyclic;
    f.add("cycle", cyclic);
    f.add("invalid", { role: "user", content: { unsupported: true } });
    f.controls.rejectEventIds.add("invalid");
    f.add("u2", { role: "user", content: "later source" });
    const sync = await f.call("gemination_memory_sync");
    expect(sync.isError).toBeUndefined();
    expect(sync.details.skipped.map((item: Value) => item.id)).toEqual(["cycle", "invalid"]);
    expect(sync.details.coverage).toMatchObject({ pending_native_events: 0, omitted_native_events: 2, complete: false });
    expect([...f.stored().keys()]).toEqual(["u1", "u2"]);
    await f.install(f.pi, key);
    const resumed = await f.call("gemination_memory_search", { query: "source" });
    expect(resumed.details.hits.map((hit: Value) => hit.id)).toEqual(["u1", "u2"]);
    expect(resumed.details.coverage.omitted_native_events).toBe(2);
  });

  test("a busy archive does not enter content-conflict recovery or advance native receipts", async () => {
    const f = await fixture();
    f.add("u1", { role: "user", content: "retry unchanged" });
    f.controls.busyAppend = 1;
    await f.emit("agent_end");
    expect(f.receipts()).toHaveLength(0);
    expect(f.requests.filter(request => request.method === "GET")).toHaveLength(0);
    await f.emit("agent_end");
    expect(f.receipts()).toHaveLength(1);
    expect(f.stored().size).toBe(1);
  });

  test("automatic evidence preserves field byte ranges and tool IDs separately from raw JSON read ranges", async () => {
    const f = await fixture();
    f.add("a1", { role: "assistant", content: [{ type: "toolCall", id: "tool-1", name: "read", arguments: { path: "topic.ts" } }] });
    f.add("t1", { role: "toolResult", toolCallId: "tool-1", toolName: "read", content: [{ type: "text", text: "topic 한글 😀" }] });
    await f.emit("agent_end");
    await f.emit("before_agent_start", { prompt: "topic" });
    const context = await f.emit("context", { messages: [{ role: "user", content: "initial" }] });
    const text = context.messages[1].content[0].text;
    const evidence = JSON.parse(text.slice(text.indexOf("\n") + 1));
    expect(evidence.hits.find((hit: Value) => hit.id === "t1")).toMatchObject({ field: "content[0].text", range_basis: "field_utf8_bytes", tool_call_id: "tool-1" });
    expect(evidence.hits.find((hit: Value) => hit.id === "a1").tool_call_ids).toEqual(["tool-1"]);
    const page = await f.call("gemination_memory_read", { id: "t1" });
    expect(page.details.range_basis).toBe("message_json_utf8_bytes");
    expect(page.details.source_version.status).toBe("matches_current_native");
  });

  test("multiple search chunks verify one large native source once per query and recheck on the next query", async () => {
    const f = await fixture();
    f.add("t1", { role: "toolResult", toolName: "read", toolCallId: "chunks", content: "searchable large source" });
    await f.emit("agent_end");
    f.controls.duplicateHits = 6;
    const before = f.native.entryReads;
    await f.emit("before_agent_start", { prompt: "searchable" });
    expect(f.native.entryReads - before).toBeLessThanOrEqual(2);
    f.entries.get("t1")!.message!.content = "native prune";
    await f.emit("before_agent_start", { prompt: "searchable" });
    const context = await f.emit("context", { messages: [{ role: "user", content: "current" }] });
    expect(JSON.stringify(context)).not.toContain("searchable large source");
  });

  test("restart restores receipt state and a credential change backfills the new namespace", async () => {
    const f = await fixture();
    f.add("u1", { role: "user", content: "restart" });
    await f.emit("agent_end");
    await f.install(f.pi, key);
    await f.emit("session_start");
    await f.emit("agent_end");
    expect(f.requests.filter(r => r.path === "/events")).toHaveLength(1);
    await f.install(f.pi, "rotated-fixture-key");
    await f.emit("session_start");
    await f.emit("agent_end");
    expect(f.requests.filter(r => r.path === "/events")).toHaveLength(2);
    expect(f.databases.get("Bearer rotated-fixture-key:omp-native-session-1")?.size).toBe(1);
  });

  test("automatic recall excludes sibling branches; explicit whole-session search remains available", async () => {
    const f = await fixture();
    f.add("root", { role: "user", content: "common" });
    f.add("left", { role: "assistant", content: "decision-left" });
    await f.emit("agent_end");
    f.native.leaf = "root";
    await f.emit("session_tree", { newLeafId: "root" });
    f.add("right", { role: "assistant", content: "decision-right" });
    await f.emit("agent_end");
    await f.emit("before_agent_start", { prompt: "decision" });
    expect(f.requests.at(-1)?.body.allowed_event_ids).toEqual(["root", "right"]);
    const recalled = await f.emit("context", { messages: [{ role: "user", content: "decision?" }] });
    expect(JSON.stringify(recalled)).toContain("decision-right");
    expect(JSON.stringify(recalled)).not.toContain("decision-left");
    const explicit = await f.call("gemination_memory_search", { query: "decision", branch_only: false });
    expect(explicit.details.hits).toHaveLength(2);
    const blocked = await f.call("gemination_memory_read", { id: "left" });
    expect(blocked.isError).toBe(true);
    const read = await f.call("gemination_memory_read", { id: "left", session_id: "omp-native-session-1" });
    expect(read.isError).toBeUndefined();
  });

  test("a late append response cannot place a receipt in a newly switched session", async () => {
    const f = await fixture();
    f.add("u1", { role: "user", content: "old session" });
    f.controls.holdAppend = deferred();
    const pending = f.emit("agent_end");
    await f.controls.appendStarted.promise;
    f.native.id = "native-session-2";
    f.native.leaf = null;
    await f.emit("session_switch");
    f.controls.holdAppend.resolve();
    await pending;
    expect(f.receipts()).toHaveLength(0);
    expect(f.native.leaf).toBeNull();
    expect(f.stored("omp-native-session-1").size).toBe(1);
  });

  test("a late search is discarded after branch navigation", async () => {
    const f = await fixture();
    f.add("u1", { role: "user", content: "old result" });
    await f.emit("agent_end");
    f.controls.holdSearch = deferred();
    const pending = f.emit("before_agent_start", { prompt: "old" });
    await f.controls.searchStarted.promise;
    f.native.leaf = null;
    await f.emit("session_tree");
    f.controls.holdSearch.resolve();
    await pending;
    expect(await f.emit("context", { messages: [{ role: "user", content: "fresh" }] })).toBeUndefined();
  });

  test.each(["search", "read"])("a late default %s rejects a native rewind before its lifecycle event arrives", async operation => {
    const f = await fixture();
    f.add("root", { role: "user", content: "common root" });
    f.add("left", { role: "assistant", content: "left decision" });
    await f.emit("agent_end");
    const leftLeaf = f.native.leaf;
    f.native.leaf = "root";
    await f.emit("session_tree");
    f.add("right", { role: "assistant", content: "right decision" });
    await f.emit("agent_end");
    const rightLeaf = f.native.leaf;
    f.native.leaf = leftLeaf;
    await f.emit("session_tree");
    const held = deferred();
    if (operation === "search") f.controls.holdSearch = held;
    else f.controls.holdRead = held;
    const pending = f.call("gemination_memory_" + operation, operation === "search" ? { query: "decision" } : { id: "left" });
    await (operation === "search" ? f.controls.searchStarted.promise : f.controls.readStarted.promise);
    f.native.leaf = rightLeaf;
    held.resolve();
    const result = await pending;
    expect(result.isError).toBe(true);
    expect(result.content[0].text).toContain("native branch changed");
    expect(f.stored().get("left")?.message.content).toBe("left decision");
  });

  test("automatic recall honors a newly appended reset boundary before the lifecycle notification", async () => {
    const f = await fixture();
    f.add("u1", { role: "user", content: "pre-clear historical" });
    await f.emit("agent_end");
    f.controls.holdSearch = deferred();
    const pending = f.emit("before_agent_start", { prompt: "historical" });
    await f.controls.searchStarted.promise;
    f.entries.set("reset", { id: "reset", parentId: f.native.leaf, type: "reset_boundary" });
    f.native.leaf = "reset";
    f.controls.holdSearch.resolve();
    await pending;
    expect(await f.emit("context", { messages: [{ role: "user", content: "fresh" }] })).toBeUndefined();
  });

  test("events appended during a capture response are saved by the next delta", async () => {
    const f = await fixture();
    f.add("u1", { role: "user", content: "first" });
    f.controls.holdAppend = deferred();
    const pending = f.emit("agent_end");
    await f.controls.appendStarted.promise;
    f.add("u2", { role: "user", content: "arrived while saving" });
    f.controls.holdAppend.resolve();
    await pending;
    await f.emit("agent_end");
    expect([...f.stored().keys()]).toEqual(["u1", "u2"]);
    expect(f.requests.filter(r => r.path === "/events")[1]?.body.events.map((event: Value) => event.id)).toEqual(["u2"]);
  });

  test("bounded backfill exposes remaining events and continues without dropping source messages", async () => {
    const f = await fixture();
    for (let i = 0; i < 260; i++) f.add("m" + i, { role: "user", content: "entry " + i });
    const first = await f.call("gemination_memory_sync", { max_batches: 1 });
    expect(first.details.appended).toBe(256);
    expect(first.details.pending_events).toBe(4);
    const second = await f.call("gemination_memory_sync");
    expect(second.details.appended).toBe(4);
    expect(second.details.pending_events).toBe(0);
    expect(f.stored().size).toBe(260);
    expect(f.native.branchReads).toBe(1);
  });

  test.each(["session-switch", "branch-rewind", "reset-without-event"])("one multi-batch sync cannot continue into a changed native scope: %s", async change => {
    const f = await fixture();
    for (let i = 0; i < 260; i++) f.add("m" + i, { role: "user", content: "original source " + i });
    f.controls.holdAppend = deferred();
    const pending = f.call("gemination_memory_sync", { max_batches: 4 });
    await f.controls.appendStarted.promise;
    if (change === "session-switch") {
      f.native.id = "new-session";
      f.native.leaf = null;
      await f.emit("session_switch");
    } else if (change === "branch-rewind") {
      f.native.leaf = "m0";
    } else {
      f.entries.set("reset", { id: "reset", parentId: f.native.leaf, type: "reset_boundary" });
      f.native.leaf = "reset";
    }
    f.add("new-context", { role: "user", content: "source from the newly selected context" });
    f.controls.holdAppend.resolve();
    const result = await pending;
    expect(result.isError).toBe(true);
    expect(f.requests.filter(request => request.path === "/events")).toHaveLength(1);
    expect(f.stored("omp-native-session-1").size).toBe(256);
    expect(f.stored("omp-new-session").size).toBe(0);
    expect(f.stored("omp-native-session-1").has("new-context")).toBe(false);
    expect(f.receipts()).toHaveLength(0);
  });

  test("native notes survive restart and lost acknowledgements with one source identity", async () => {
    const f = await fixture();
    f.add("u1", { role: "user", content: "original goal" });
    f.controls.loseAppend = 1;
    const failed = await f.call("gemination_memory_remember", { text: "Remember 결정 😀" }, "note-call");
    expect(failed.isError).toBe(true);
    const saved = await f.call("gemination_memory_remember", { text: "Remember 결정 😀" }, "note-call");
    expect(saved.details.replayed).toBe(1);
    expect([...f.entries.values()].filter(entry => entry.customType === "com.gemination.memory.note.v1")).toHaveLength(1);
    const immediate = await f.call("gemination_memory_search", { query: "결정" });
    expect(immediate.details.hits.map((hit: Value) => hit.id)).toEqual([saved.details.id]);
    expect(immediate.details.coverage.pending_native_events).toBe(1);
    await f.install(f.pi, key);
    await f.emit("session_start");
    const restored = await f.call("gemination_memory_search", { query: "결정" });
    expect(restored.details.hits.map((hit: Value) => hit.id)).toEqual([saved.details.id]);
    await f.emit("agent_end");
    expect(f.stored().size).toBe(2);
    const found = await f.call("gemination_memory_search", { query: "결정" });
    expect(found.details.hits.map((hit: Value) => hit.id)).toEqual([saved.details.id]);
  });

  test("first-use retrieval reports incomplete coverage and explicit sync completes bounded batches", async () => {
    const f = await fixture();
    for (let i = 0; i < 260; i++) f.add("m" + i, { role: "user", content: "history " + i });
    const before = f.entries.size;
    const query = await f.call("gemination_memory_search", { query: "history" });
    expect(query.details.coverage).toEqual({ native_branch_events: 260, pending_native_events: 260, omitted_native_events: 0, diverged_native_events: 0, complete: false });
    expect(f.entries.size).toBe(before);
    await f.emit("before_agent_start", { prompt: "history" });
    const context = await f.emit("context", { messages: [{ role: "user", content: "initial goal" }] });
    expect(context.messages[0].content).toBe("initial goal");
    expect(JSON.stringify(context)).toContain("pending_native_events");
    const sync = await f.call("gemination_memory_sync");
    expect(sync.details).toMatchObject({ appended: 260, pending_events: 0, batches: 2 });
    const complete = await f.call("gemination_memory_search", { query: "history" });
    expect(complete.details.coverage.complete).toBe(true);
  });

  test("an older local store invalidates the remembered frontier without writes during search", async () => {
    const f = await fixture();
    f.add("u1", { role: "user", content: "authoritative native source" });
    await f.emit("agent_end");
    f.databases.delete("Bearer " + key + ":omp-native-session-1");
    const nativeCount = f.entries.size;
    const query = await f.call("gemination_memory_search", { query: "source" });
    expect(query.details.coverage.complete).toBe(false);
    expect(query.details.coverage.pending_native_events).toBe(1);
    expect(f.entries.size).toBe(nativeCount);
    await f.call("gemination_memory_sync");
    expect(f.stored().get("u1")?.message).toEqual(f.entries.get("u1")?.message);
  });

  test("store replacement during an in-flight capture cannot overwrite the rebuilt backfill frontier", async () => {
    const f = await fixture();
    f.add("u1", { role: "user", content: "old confirmed source" });
    await f.emit("agent_end");
    f.add("u2", { role: "user", content: "new pending source" });
    f.controls.holdAppend = deferred();
    f.controls.appendStarted = deferred();
    const pending = f.emit("agent_end");
    await f.controls.appendStarted.promise;
    f.databases.delete("Bearer " + key + ":omp-native-session-1");
    const query = await f.call("gemination_memory_search", { query: "source" });
    expect(query.details.coverage.pending_native_events).toBe(2);
    f.controls.holdAppend.resolve();
    await pending;
    expect(f.receipts()).toHaveLength(1);
    f.controls.holdAppend = undefined;
    const sync = await f.call("gemination_memory_sync");
    expect(sync.details.coverage.complete).toBe(true);
    expect([...f.stored().keys()]).toEqual(["u1", "u2"]);
  });

  test("successful rebuild receipts clear earlier skipped and divergent statuses across restart", async () => {
    const f = await fixture();
    f.add("u1", { role: "user", content: "valid source" });
    f.add("invalid", { role: "user", content: { unsupported: true } });
    f.controls.rejectEventIds.add("invalid");
    await f.call("gemination_memory_sync");
    f.add("t1", { role: "toolResult", toolName: "read", toolCallId: "old", content: "original source" });
    f.controls.loseAppend = 1;
    await f.emit("agent_end");
    f.entries.get("t1")!.message!.content = "pruned native source";
    await f.emit("agent_end");
    const incomplete = await f.call("gemination_memory_search", { query: "source" });
    expect(incomplete.details.coverage).toMatchObject({ omitted_native_events: 1, diverged_native_events: 1 });
    f.databases.delete("Bearer " + key + ":omp-native-session-1");
    f.entries.get("invalid")!.message!.content = "now supported source";
    f.controls.rejectEventIds.clear();
    await f.call("gemination_memory_search", { query: "source" });
    const rebuilt = await f.call("gemination_memory_sync");
    expect(rebuilt.details.coverage.complete).toBe(true);
    await f.install(f.pi, key);
    const resumed = await f.call("gemination_memory_search", { query: "source" });
    expect(resumed.details.coverage).toMatchObject({ complete: true, omitted_native_events: 0, diverged_native_events: 0 });
    expect(resumed.details.hits.map((hit: Value) => hit.id)).toEqual(["u1", "invalid", "t1"]);
  });

  test("oversized events stay in native history and do not produce a false complete coverage claim", async () => {
    const f = await fixture();
    f.add("huge", { role: "toolResult", toolName: "read", toolCallId: "large-call", content: "x".repeat(8 * 1024 * 1024) });
    const sync = await f.call("gemination_memory_sync");
    expect(sync.details.skipped.map((item: Value) => item.id)).toEqual(["huge"]);
    expect(f.stored().size).toBe(0);
    expect(f.entries.get("huge")?.message?.content.length).toBe(8 * 1024 * 1024);
    const query = await f.call("gemination_memory_search", { query: "x" });
    expect(query.details.coverage).toMatchObject({ complete: false, omitted_native_events: 1 });
    await f.install(f.pi, key);
    const resumed = await f.call("gemination_memory_search", { query: "x" });
    expect(resumed.details.coverage).toMatchObject({ complete: false, omitted_native_events: 1 });
  });

  test("overlapping prompt preparation cannot overwrite the newer turn's frozen recall", async () => {
    const f = await fixture();
    f.add("alpha", { role: "user", content: "alpha memory" });
    f.add("beta", { role: "assistant", content: "beta memory" });
    await f.emit("agent_end");
    const held = deferred();
    f.controls.holdSearch = held;
    const earlier = f.emit("before_agent_start", { prompt: "alpha" });
    await f.controls.searchStarted.promise;
    f.controls.holdSearch = undefined;
    await f.emit("before_agent_start", { prompt: "beta" });
    held.resolve();
    await earlier;
    const context = await f.emit("context", { messages: [{ role: "user", content: "current" }] });
    expect(JSON.stringify(context)).toContain("beta memory");
    expect(JSON.stringify(context)).not.toContain("alpha memory");
  });

  test("read tools request bounded server pages and preserve Unicode without modifying native history", async () => {
    const f = await fixture();
    f.add("u1", { role: "user", content: "한글😀".repeat(100) });
    await f.emit("agent_end");
    const nativeCount = f.entries.size;
    const first = await f.call("gemination_memory_read", { id: "u1", max_bytes: 256 });
    expect(first.details.truncated).toBe(true);
    expect(first.content[0].text).not.toContain("�");
    expect(f.requests.at(-1)?.search).toBe("?start_byte=0&max_bytes=256");
    const second = await f.call("gemination_memory_read", { id: "u1", start_byte: first.details.end_byte, max_bytes: 256 });
    expect(second.details.start_byte).toBe(first.details.end_byte);
    expect(second.content[0].text).not.toContain("�");
    await f.call("gemination_memory_search", { query: "한글" });
    expect(f.entries.size).toBe(nativeCount);
  });

  test("does not advance the native frontier on a malformed append acknowledgement", async () => {
    const f = await fixture();
    f.add("u1", { role: "user", content: "must stay pending" });
    f.controls.badReceipt = true;
    await f.emit("agent_end");
    expect(f.receipts()).toHaveLength(0);
    expect(f.warnings.join(" ")).toContain("Invalid local memory append receipt");
    f.controls.badReceipt = false;
    await f.emit("agent_end");
    expect(f.receipts()).toHaveLength(1);
  });

  test("clear respects the native reset boundary on future prompts and after restart", async () => {
    const f = await fixture();
    f.add("u1", { role: "user", content: "remember me" });
    await f.emit("agent_end");
    await f.emit("before_agent_start", { prompt: "remember" });
    f.entries.set("reset", { id: "reset", parentId: f.native.leaf, type: "reset_boundary" });
    f.native.leaf = "reset";
    await f.emit("session_clear");
    expect(await f.emit("context", { messages: [] })).toBeUndefined();
    await f.emit("before_agent_start", { prompt: "remember" });
    expect(f.requests.at(-1)?.body.allowed_event_ids).toEqual([]);
    expect(await f.emit("context", { messages: [{ role: "user", content: "remember?" }] })).toBeUndefined();
    const explicit = await f.call("gemination_memory_search", { query: "remember", branch_only: false });
    expect(explicit.details.hits.map((hit: Value) => hit.id)).toEqual(["u1"]);
    f.add("u2", { role: "user", content: "remember fresh" });
    await f.emit("agent_end");
    await f.install(f.pi, key);
    await f.emit("session_start");
    const resumed = await f.call("gemination_memory_search", { query: "remember" });
    expect(resumed.details.hits.map((hit: Value) => hit.id)).toEqual(["u2"]);
    f.ctx.model.provider = "other";
    const count = f.requests.length;
    await f.emit("before_agent_start", { prompt: "remember" });
    await f.emit("agent_end");
    expect(f.requests.length).toBe(count);
    expect(await f.emit("context", { messages: [] })).toBeUndefined();
  });

  test.each([{ supported: false }, { discoveryStatus: 404 }, { baseUrl: "https://example.invalid/v1" }])("unsupported or nonlocal gateways leave native state alone: %j", async options => {
    const f = await fixture(options);
    expect(f.handlers.size).toBe(0);
    expect(f.tools.size).toBe(0);
    expect(f.entries.size).toBe(0);
    expect(f.warnings).toHaveLength(0);
  });

  test("generated companion contains no secret and does not register or replace a provider", () => {
    const source = renderOmpMemoryExtension("http://127.0.0.1:8042/v1");
    expect(source).toContain("GEMINATION_PROVIDER_API_KEY");
    expect(source).not.toContain(key);
    expect(source).not.toContain("registerProvider");
    expect(source).not.toContain("Idempotency-Key");
  });
});
