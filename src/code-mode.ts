import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import type { CallToolResult } from "@modelcontextprotocol/sdk/types.js";
import * as z from "zod/v4";
import type { FileReceipt } from "./file-receipts.ts";
import { killProcessGracefully } from "./platform.ts";
import { buildSanitizedChildEnv } from "./security.ts";
import type { ToolContext } from "./types.ts";

export const MAX_CODE_MODE_TIMEOUT_MS = 60_000;
export const MAX_CODE_MODE_TOOL_CALLS = 50;
export const MAX_CODE_MODE_CODE_BYTES = 65_536;
// One frame may carry a workspace file. This ceiling is independent of the
// caller's (usually much smaller) final response budget.
const MAX_FRAME_BYTES = 12 * 1024 * 1024;
const MAX_LOG_BYTES = 32_768;
const CALL_LIMIT_ERROR = `Tool call limit (${MAX_CODE_MODE_TOOL_CALLS}) exceeded in a single execute_code run.`;

export type CodeModeLanguage = "ts" | "js" | "python";

export interface RegisteredToolSpec {
  name: string;
  description: string;
  inputSchema: Record<string, z.ZodType>;
  annotations?: Record<string, unknown>;
  handler: (args: Record<string, unknown>) => Promise<CallToolResult> | CallToolResult;
}

export type ToolRegistry = Map<string, RegisteredToolSpec>;

export interface ToolRegistrar {
  registerTool(
    name: string,
    config: {
      description?: string;
      inputSchema?: Record<string, z.ZodType>;
      annotations?: Record<string, unknown>;
    },
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    handler: (args: any) => Promise<CallToolResult> | CallToolResult,
  ): void;
}

export interface CodeModeDeps {
  server: McpServer;
  registry: ToolRegistry;
  ctx: ToolContext;
  runTool: (
    toolName: string,
    summary: string,
    fn: (auditReceipt: (receipt: FileReceipt) => void) => Promise<CallToolResult> | CallToolResult,
  ) => Promise<CallToolResult>;
  jsonResult: (data: unknown) => CallToolResult;
  errorResult: (message: string) => CallToolResult;
}

export function createCodeModeToolCollector(): { registrar: ToolRegistrar; registry: ToolRegistry } {
  const registry: ToolRegistry = new Map();
  const registrar: ToolRegistrar = {
    registerTool(name, config, handler) {
      registry.set(name, {
        name,
        description: config.description ?? "",
        inputSchema: config.inputSchema ?? {},
        annotations: config.annotations,
        handler: handler as RegisteredToolSpec["handler"],
      });
    },
  };
  return { registrar, registry };
}

interface JsonSchemaNode {
  type?: string | string[];
  enum?: unknown[];
  const?: unknown;
  items?: JsonSchemaNode;
  properties?: Record<string, JsonSchemaNode>;
  required?: string[];
  anyOf?: JsonSchemaNode[];
  oneOf?: JsonSchemaNode[];
  description?: string;
}

function jsonSchemaToTs(node: JsonSchemaNode | undefined): string {
  if (!node) return "unknown";
  if (node.const !== undefined) return JSON.stringify(node.const);
  if (Array.isArray(node.enum) && node.enum.length > 0) {
    return node.enum.map((v) => JSON.stringify(v)).join(" | ");
  }
  const union = node.anyOf ?? node.oneOf;
  if (Array.isArray(union) && union.length > 0) {
    return union.map((child) => jsonSchemaToTs(child)).join(" | ");
  }
  const rawType = Array.isArray(node.type) ? node.type[0] : node.type;
  switch (rawType) {
    case "string":
      return "string";
    case "integer":
    case "number":
      return "number";
    case "boolean":
      return "boolean";
    case "null":
      return "null";
    case "array":
      return `${jsonSchemaToTs(node.items)}[]`;
    case "object": {
      if (!node.properties || Object.keys(node.properties).length === 0) {
        return "Record<string, unknown>";
      }
      const req = new Set(node.required ?? []);
      const fields = Object.entries(node.properties).map(
        ([k, v]) => `${k}${req.has(k) ? "" : "?"}: ${jsonSchemaToTs(v)}`,
      );
      return `{ ${fields.join("; ")} }`;
    }
    default:
      return "unknown";
  }
}

function jsonSchemaToPy(node: JsonSchemaNode | undefined): string {
  if (!node) return "Any";
  if (node.const !== undefined) return `Literal[${JSON.stringify(node.const)}]`;
  if (Array.isArray(node.enum) && node.enum.length > 0) {
    return `Literal[${node.enum.map((v) => JSON.stringify(v)).join(", ")}]`;
  }
  const union = node.anyOf ?? node.oneOf;
  if (Array.isArray(union) && union.length > 0) {
    return union.map((child) => jsonSchemaToPy(child)).join(" | ");
  }
  const rawType = Array.isArray(node.type) ? node.type[0] : node.type;
  switch (rawType) {
    case "string":
      return "str";
    case "integer":
      return "int";
    case "number":
      return "float";
    case "boolean":
      return "bool";
    case "null":
      return "None";
    case "array":
      return `list[${jsonSchemaToPy(node.items)}]`;
    case "object":
      return "dict[str, Any]";
    default:
      return "Any";
  }
}

function buildToolSignatures(spec: RegisteredToolSpec): { tsSignature: string; pySignature: string } {
  const keys = Object.keys(spec.inputSchema);
  if (keys.length === 0) {
    return {
      tsSignature: `gemination.${spec.name}(): Promise<any>`,
      pySignature: `gemination.${spec.name}() -> Any`,
    };
  }
  try {
    const schema = z.toJSONSchema(z.object(spec.inputSchema)) as JsonSchemaNode;
    const props = schema.properties ?? {};
    const required = new Set(schema.required ?? []);
    const tsFields = Object.entries(props).map(
      ([k, v]) => `${k}${required.has(k) ? "" : "?"}: ${jsonSchemaToTs(v)}`,
    );
    const pyFields = Object.entries(props).map(
      ([k, v]) => `${k}: ${jsonSchemaToPy(v)}${required.has(k) ? "" : " = ..."}`,
    );
    const hasRequired = required.size > 0;
    return {
      tsSignature: `gemination.${spec.name}(args${hasRequired ? "" : "?"}: { ${tsFields.join("; ")} }): Promise<any>`,
      pySignature: `gemination.${spec.name}(${pyFields.join(", ")}) -> Any`,
    };
  } catch {
    return {
      tsSignature: `gemination.${spec.name}(args?: Record<string, unknown>): Promise<any>`,
      pySignature: `gemination.${spec.name}(**kwargs: Any) -> Any`,
    };
  }
}

export function resolvePythonBinary(): string | null {
  return Bun.which("python3") ?? Bun.which("python") ?? null;
}

const BUN_CODE_RUNNER = `
const realWrite = (line) => new Promise((resolve, reject) => {
  process.stdout.write(line + "\\n", err => err ? reject(err) : resolve());
});
const stdinStream = Bun.stdin.stream();
const decoder = new TextDecoder();
const pending = new Map();
let nextId = 1;
let runResolve;
const runPromise = new Promise((resolve) => { runResolve = resolve; });

async function readLoop() {
  let buf = "";
  for await (const chunk of stdinStream) {
    buf += decoder.decode(chunk, { stream: true });
    let nl;
    while ((nl = buf.indexOf("\\n")) !== -1) {
      const line = buf.slice(0, nl).trim();
      buf = buf.slice(nl + 1);
      if (!line) continue;
      let msg;
      try { msg = JSON.parse(line); } catch { continue; }
      if (msg.type === "run") {
        runResolve(msg);
      } else if (msg.type === "result") {
        const entry = pending.get(msg.id);
        if (entry) {
          pending.delete(msg.id);
          if (msg.ok) entry.resolve(msg.value);
          else entry.reject(new Error(msg.error || "Tool call failed"));
        }
      }
    }
  }
  for (const [, entry] of pending) {
    entry.reject(new Error("RPC channel closed"));
  }
  pending.clear();
}

readLoop().catch(() => process.exit(1));

function callTool(tool, args) {
  if (nextId > ${MAX_CODE_MODE_TOOL_CALLS}) throw new Error(${JSON.stringify(CALL_LIMIT_ERROR)});
  const id = nextId++;
  const line = JSON.stringify({ type: "call", id, tool, args: args ?? {} });
  if (Buffer.byteLength(line) > ${MAX_FRAME_BYTES}) throw new Error("Tool arguments exceed the runner limit.");
  return new Promise((resolve, reject) => {
    pending.set(id, { resolve, reject });
    realWrite(line).catch(err => {
      pending.delete(id);
      reject(err);
    });
  });
}

const gemination = new Proxy(Object.create(null), {
  get(_target, prop) {
    if (typeof prop !== "string" || prop === "then" || prop.startsWith("_")) return undefined;
    return (args) => callTool(prop, args);
  },
});

const logs = [];
let logBytes = 0;
let truncated = false;
function clip(text, limit) {
  if (text.length <= limit && Buffer.byteLength(text) <= limit) return text;
  truncated = true;
  const { read } = new TextEncoder().encodeInto(text, new Uint8Array(limit));
  return text.slice(0, read);
}
function pushLog(prefix, args) {
  const remaining = ${MAX_LOG_BYTES} - logBytes;
  if (logs.length >= 200 || !remaining) {
    truncated = true;
    return;
  }
  const text = args.map((a) => {
    if (typeof a === "string") return a;
    try { return JSON.stringify(a); } catch { return String(a); }
  }).join(" ");
  const line = clip(prefix + text, remaining);
  logBytes += Buffer.byteLength(line);
  logs.push(line);
}
const safeConsole = Object.freeze({
  log: (...args) => pushLog("", args),
  info: (...args) => pushLog("", args),
  warn: (...args) => pushLog("[warn] ", args),
  error: (...args) => pushLog("[error] ", args),
});

async function finish(result) {
  let line = JSON.stringify({ type: "done", ...result, logs, truncated });
  if (Buffer.byteLength(line) > ${MAX_FRAME_BYTES}) {
    line = JSON.stringify({ type: "done", ok: result.ok, value: "[truncated]", logs, truncated: true });
  }
  await realWrite(line);
}

(async () => {
  try {
    const startMsg = await runPromise;
    const fn = new Function("return (" + startMsg.fnSource + ")")();
    const value = await fn(
      gemination,
      safeConsole,
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
    );
    await finish({ ok: true, value: typeof value === "string" ? clip(value, startMsg.limit) : value ?? null });
  } catch (err) {
    const message = err && typeof err === "object" && "message" in err ? String(err.message) : String(err);
    await finish({ ok: false, error: clip(message, ${MAX_LOG_BYTES}) });
  } finally {
    process.exit(0);
  }
})();
`;

const PYTHON_CODE_RUNNER = `
import io
import json
import sys
import builtins as _builtins

_rpc_in = sys.stdin
_rpc_out = sys.stdout
_next_id = 1

_ALLOWED_IMPORTS = {
    "json", "re", "math", "datetime", "collections", "itertools",
    "functools", "statistics", "typing", "dataclasses", "difflib",
    "fnmatch", "posixpath", "base64", "hashlib", "decimal", "fractions",
    "random", "string", "textwrap", "operator", "bisect", "heapq",
    "copy", "enum", "urllib.parse", "urllib",
}

def _safe_import(name, globals=None, locals=None, fromlist=(), level=0):
    if level != 0:
        raise ImportError("Relative imports are not allowed in code mode")
    root = name.split(".")[0]
    if name not in _ALLOWED_IMPORTS and root not in _ALLOWED_IMPORTS:
        raise ImportError(f"Module '{name}' is blocked in Code Mode; use gemination.* tools instead")
    if name == "urllib" and fromlist and any(f != "parse" for f in fromlist):
        raise ImportError("Only urllib.parse is allowed in Code Mode")
    return _builtins.__import__(name, globals, locals, fromlist, level)

_BLOCKED_BUILTINS = {
    "open", "eval", "exec", "compile", "input", "__import__",
    "breakpoint", "memoryview", "help", "exit", "quit",
}
_SAFE_BUILTINS = {
    k: v for k, v in vars(_builtins).items() if k not in _BLOCKED_BUILTINS
}
_SAFE_BUILTINS["__import__"] = _safe_import

def _rpc_write(obj):
    line = json.dumps(obj, ensure_ascii=False, default=str, allow_nan=False)
    if len(line.encode("utf-8")) > ${MAX_FRAME_BYTES}:
        if obj["type"] == "call":
            raise ValueError("Tool arguments exceed the runner limit.")
        line = json.dumps({"type": "done", "ok": obj["ok"], "value": "[truncated]", "logs": obj["logs"], "truncated": True})
    _rpc_out.write(line + "\\n")
    _rpc_out.flush()

def _rpc_call(tool, args):
    global _next_id
    if _next_id > ${MAX_CODE_MODE_TOOL_CALLS}:
        raise RuntimeError(${JSON.stringify(CALL_LIMIT_ERROR)})
    req_id = _next_id
    _next_id += 1
    _rpc_write({"type": "call", "id": req_id, "tool": tool, "args": args})
    line = _rpc_in.readline()
    if not line:
        raise RuntimeError("RPC channel closed")
    msg = json.loads(line)
    if not msg.get("ok"):
        raise RuntimeError(msg.get("error") or "Tool call failed")
    return msg.get("value")

class _GeminationProxy:
    def __getattr__(self, name):
        if name.startswith("_"):
            raise AttributeError(name)
        def _invoke(*args, **kwargs):
            if len(args) == 1 and isinstance(args[0], dict) and not kwargs:
                payload = args[0]
            elif len(args) == 0:
                payload = kwargs
            else:
                raise TypeError(f"gemination.{name} expects keyword arguments or a single dict argument")
            return _rpc_call(name, payload)
        return _invoke

class _Capture(io.StringIO):
    remaining = ${MAX_LOG_BYTES}
    truncated = False

    def clip(self, text, limit):
        data = text[:limit].encode("utf-8", "replace")[:limit]
        part = data.decode("utf-8", "ignore")
        if len(part) < len(text):
            self.truncated = True
        return part

    def write(self, text):
        part = self.clip(text, self.remaining)
        self.remaining -= len(part.encode("utf-8"))
        super().write(part)
        return len(text)

def _main():
    first = _rpc_in.readline()
    if not first:
        return
    start_msg = json.loads(first)
    code = start_msg.get("code", "")
    indented = "\\n".join(("    " + ln) if ln.strip() else "" for ln in code.splitlines())
    if not indented.strip():
        indented = "    return None"
    wrapped = "def __gemination_user_main__(gemination):\\n" + indented + "\\n"
    capture = _Capture()
    sys.stdout = capture
    try:
        ns = {"__builtins__": _SAFE_BUILTINS}
        compiled = _builtins.compile(wrapped, "<gemination-code-mode>", "exec")
        _builtins.exec(compiled, ns, ns)
        value = ns["__gemination_user_main__"] (_GeminationProxy())
        if isinstance(value, str):
            value = capture.clip(value, start_msg["limit"])
        result = {"ok": True, "value": value}
    except Exception as exc:
        result = {"ok": False, "error": capture.clip(f"{type(exc).__name__}: {exc}", ${MAX_LOG_BYTES})}
    try:
        lines = [ln for ln in capture.getvalue().splitlines() if ln]
        _rpc_write({"type": "done", **result, "logs": lines[:200], "truncated": capture.truncated or len(lines) > 200})
    except (ValueError, TypeError, RecursionError):
        _rpc_write({"type": "done", "ok": False, "error": "Result must be JSON serializable.", "logs": []})
    finally:
        sys.stdout = _rpc_out

_main()
`;

function transpileBunUserCode(code: string, language: "ts" | "js"): string {
  const wrapped =
    "async function __gemination_user_main__(gemination, console, process, Bun, fetch, require, globalThis, Worker, WebSocket, Deno) {\n" +
    code +
    "\n}";
  if (language === "js") {
    return wrapped;
  }
  const transpiler = new Bun.Transpiler({ loader: "ts" });
  return transpiler.transformSync(wrapped).trim();
}

function parseCallToolResult(res: CallToolResult): { ok: boolean; value?: unknown; error?: string } {
  const firstText = res.content.find((c): c is { type: "text"; text: string } => c.type === "text")?.text ?? "";
  let parsed: unknown = firstText;
  try {
    parsed = firstText ? JSON.parse(firstText) : null;
  } catch {
    parsed = firstText;
  }
  if (res.isError) {
    const errMsg =
      parsed && typeof parsed === "object" && "error" in parsed && typeof (parsed as { error?: unknown }).error === "string"
        ? (parsed as { error: string }).error
        : firstText || "Tool returned an error";
    return { ok: false, error: errMsg };
  }
  return { ok: true, value: parsed };
}

interface ExecuteCodeOutcome {
  ok: boolean;
  language: CodeModeLanguage;
  value?: unknown;
  logs: string[];
  toolCalls: number;
  durationMs: number;
  error?: string;
  truncated?: boolean;
}

async function executeTrustedCode(
  registry: ToolRegistry,
  language: CodeModeLanguage,
  code: string,
  timeoutMs: number,
  maxOutputBytes: number,
): Promise<ExecuteCodeOutcome> {
  const started = Date.now();
  let spawnCmd: string[];
  let initialMessage: Record<string, unknown>;

  if (language === "python") {
    const pythonBin = resolvePythonBinary();
    if (!pythonBin) {
      return {
        ok: false,
        language,
        logs: [],
        toolCalls: 0,
        durationMs: Date.now() - started,
        error: "Python runtime (python3/python) was not found on PATH. Use language='ts' or 'js' (Bun) instead.",
      };
    }
    spawnCmd = [pythonBin, "-I", "-X", "utf8", "-u", "-c", PYTHON_CODE_RUNNER];
    initialMessage = { type: "run", code };
  } else {
    let fnSource: string;
    try {
      fnSource = transpileBunUserCode(code, language);
    } catch (err) {
      return {
        ok: false,
        language,
        logs: [],
        toolCalls: 0,
        durationMs: Date.now() - started,
        error: `Syntax/transpile error: ${err instanceof Error ? err.message : String(err)}`,
      };
    }
    spawnCmd = [process.execPath, "--no-env-file", "--eval", BUN_CODE_RUNNER];
    initialMessage = { type: "run", fnSource };
  }

  const directory = mkdtempSync(join(tmpdir(), "gemination-codemode-"));
  try {
    const limit = Math.min(maxOutputBytes, Math.floor(MAX_FRAME_BYTES / 8));
    return await runChild(registry, language, spawnCmd, directory, { ...initialMessage, limit }, timeoutMs, started);
  } catch {
    return {
      ok: false, language, logs: [], toolCalls: 0, durationMs: Date.now() - started,
      error: "Unable to start the local code runner.",
    };
  } finally {
    rmSync(directory, { recursive: true, force: true, maxRetries: 2 });
  }
}

async function runChild(
  registry: ToolRegistry,
  language: CodeModeLanguage,
  spawnCmd: string[],
  directory: string,
  initialMessage: Record<string, unknown>,
  timeoutMs: number,
  started: number,
): Promise<ExecuteCodeOutcome> {
  const processGroup = process.platform !== "win32";
  const proc = Bun.spawn(spawnCmd, {
    cwd: directory,
    env: buildSanitizedChildEnv(),
    stdin: "pipe",
    stdout: "pipe",
    stderr: "pipe",
    detached: processGroup,
  });
  const stdout = proc.stdout.getReader();
  const stderr = proc.stderr.getReader();
  const operations: Promise<void>[] = [];
  let closed = false;
  let drained = false;
  const failure = (error: string): ExecuteCodeOutcome => ({
    ok: false, language, logs: [], toolCalls: operations.length, durationMs: Date.now() - started, error,
  });

  async function send(payload: Record<string, unknown>) {
    if (closed) return;
    let line = JSON.stringify(payload);
    if (Buffer.byteLength(line) > MAX_FRAME_BYTES) {
      line = JSON.stringify({ type: "result", id: payload.id, ok: false, error: "Tool result exceeds the runner limit." });
    }
    await proc.stdin.write(line + "\n");
    await proc.stdin.flush();
  }

  async function call(id: number, tool: string, args: unknown) {
    let result;
    try {
      const spec = registry.get(tool);
      if (!spec) throw new Error(`Unknown tool "${tool}". Call search_tools to list available gemination.* methods.`);
      const parsed = z.object(spec.inputSchema).parse(args ?? {});
      result = parseCallToolResult(await spec.handler(parsed));
    } catch (err) {
      result = { ok: false, error: err instanceof Error ? err.message : String(err) };
    }
    // A script may have already returned without awaiting a tool call.
    if (!closed) await send({ type: "result", id, ...result }).catch(() => {});
  }

  async function readErrors() {
    const bytes = Buffer.alloc(8192);
    let used = 0;
    while (true) {
      const { value, done } = await stderr.read();
      if (done) break;
      const count = Math.min(value.length, bytes.length - used);
      bytes.set(value.subarray(0, count), used);
      used += count;
    }
    return new TextDecoder().decode(bytes.subarray(0, used), { stream: true }).trim();
  }

  async function readMessages() {
    const decoder = new TextDecoder("utf-8", { fatal: true });
    let line = "";
    let size = 0;
    let lastId = 0;
    let result: ExecuteCodeOutcome | undefined;
    while (!closed) {
      const { value, done } = await stdout.read();
      if (done) break;
      for (let pos = 0; pos < value.length && !closed;) {
        const newline = value.indexOf(10, pos);
        const part = value.subarray(pos, newline < 0 ? value.length : newline);
        size += part.byteLength;
        if (size > MAX_FRAME_BYTES) throw new Error("Oversized runner frame");
        line += decoder.decode(part, { stream: newline < 0 });
        if (newline < 0) break;
        pos = newline + 1;
        const msg = JSON.parse(line) as Record<string, unknown>;
        line = "";
        size = 0;
        if (result) throw new Error("Unexpected frame after result");
        if (msg.type === "call" && typeof msg.id === "number" && Number.isSafeInteger(msg.id) &&
            msg.id > lastId && typeof msg.tool === "string") {
          if (operations.length >= MAX_CODE_MODE_TOOL_CALLS) throw new Error(CALL_LIMIT_ERROR);
          lastId = msg.id;
          operations.push(call(msg.id, msg.tool, msg.args));
        } else if (msg.type === "done" && typeof msg.ok === "boolean" && Array.isArray(msg.logs) &&
            msg.logs.length <= 200 && msg.logs.every((item) => typeof item === "string")) {
          result = {
            ok: msg.ok, language, logs: msg.logs, toolCalls: operations.length, durationMs: 0,
            ...(msg.ok ? { value: msg.value } : { error: typeof msg.error === "string" ? msg.error : "Code execution failed." }),
            ...(msg.truncated === true ? { truncated: true } : {}),
          };
        } else {
          throw new Error("Unexpected runner frame");
        }
      }
    }
    if (size) throw new Error("Incomplete runner frame");
    return result;
  }

  const deadline = Promise.withResolvers<ExecuteCodeOutcome>();
  const timer = setTimeout(() => deadline.resolve(failure(`Code execution timed out after ${timeoutMs}ms.`)), timeoutMs);
  async function finish() {
    const [result, errors, exitCode] = await Promise.all([
      readMessages(), readErrors(), proc.exited, send(initialMessage),
    ]);
    drained = true;
    // Do not report success while a tool is still completing a write. The
    // deadline also covers this wait. Tools retain their own time limits.
    await Promise.all(operations);
    if (!result || exitCode !== 0) return failure(errors || `Code runner exited unexpectedly (exitCode=${exitCode}).`);
    result.durationMs = Date.now() - started;
    return result;
  }

  try {
    return await Promise.race([finish(), deadline.promise]);
  } catch (err) {
    return failure(err instanceof Error && err.message === CALL_LIMIT_ERROR ? CALL_LIMIT_ERROR : "Invalid code runner response.");
  } finally {
    closed = true;
    clearTimeout(timer);
    if (!drained) {
      killProcessGracefully(proc, true, process.platform, { processGroup });
      void stdout.cancel().catch(() => {});
      void stderr.cancel().catch(() => {});
    }
    try { await proc.stdin.end(); } catch { /* Already closed. */ }
    await proc.exited.catch(() => {});
  }
}

// Budget the complete JSON sent over stdio, including escaped text, metadata
// and log separators. encodeInto never cuts a UTF-8 code point in half.
function serializeOutcome(outcome: ExecuteCodeOutcome, limit: number): string {
  const full = JSON.stringify(outcome);
  if (Buffer.byteLength(full) <= limit) return full;
  const compact = { ...outcome, logs: [] as string[], truncated: true };
  let size = Buffer.byteLength(JSON.stringify(compact));
  if (size > limit) {
    const text = outcome.ok
      ? typeof outcome.value === "string" ? outcome.value : JSON.stringify(outcome.value) ?? ""
      : outcome.error ?? "Code execution failed.";
    let budget = Math.floor(limit / 2);
    do {
      const { read } = new TextEncoder().encodeInto(text, new Uint8Array(budget));
      const preview = text.slice(0, read) + "... [truncated]";
      if (outcome.ok) compact.value = preview;
      else compact.error = preview;
      size = Buffer.byteLength(JSON.stringify(compact));
      budget = Math.floor(budget / 2);
    } while (size > limit && budget > 0);
  }
  for (const line of outcome.logs) {
    size += Buffer.byteLength(JSON.stringify(line)) + Number(compact.logs.length > 0);
    if (size > limit) break;
    compact.logs.push(line);
  }
  return JSON.stringify(compact);
}

export function registerCodeModeTools(deps: CodeModeDeps): void {
  const { server, registry, ctx, runTool, jsonResult, errorResult } = deps;

  server.registerTool(
    "search_tools",
    {
      description:
        "Inspect Gemination's Code Mode API surface (TypeScript/Bun and Python signatures, allowed workspace roots, and capabilities). Call this before execute_code to discover exact method names and argument shapes.",
      inputSchema: {
        query: z.string().optional().describe("Optional keyword filter matched against tool names and descriptions."),
        language: z.enum(["ts", "python", "both"]).optional().default("both"),
      },
      annotations: {
        readOnlyHint: true,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: false,
      },
    },
    ({ query, language }) =>
      runTool("search_tools", `search_tools ${query ?? "*"}`, () => {
        const needle = query?.trim().toLowerCase() ?? "";
        const tokens = needle ? needle.split(/\s+/).filter(Boolean) : [];
        const matched = [...registry.values()].filter((spec) => {
          if (tokens.length === 0) return true;
          const haystack = `${spec.name} ${spec.description}`.toLowerCase();
          return tokens.every((tok) => haystack.includes(tok));
        });

        const tools = matched.map((spec) => {
          const sigs = buildToolSignatures(spec);
          return {
            name: spec.name,
            description: spec.description,
            readOnly: Boolean(spec.annotations?.readOnlyHint),
            destructive: Boolean(spec.annotations?.destructiveHint),
            ...(language === "ts" || language === "both" ? { tsSignature: sigs.tsSignature } : {}),
            ...(language === "python" || language === "both" ? { pySignature: sigs.pySignature } : {}),
          };
        });

        const pythonAvailable = resolvePythonBinary() !== null;

        return jsonResult({
          mode: "code-mode",
          runtimes: {
            bun: true,
            python: pythonAvailable,
          },
          roots: ctx.config.roots,
          readonlyRoots: ctx.config.readonlyRoots ?? [],
          defaultCwd: ctx.defaultCwd,
          capabilities: {
            allowRead: true,
            allowWrite: ctx.config.allowWrite,
            allowShell: ctx.config.allowShell,
            shieldSecrets: ctx.config.shieldSecrets,
            codeMode: true,
          },
          limits: {
            maxTimeoutMs: MAX_CODE_MODE_TIMEOUT_MS,
            maxToolCallsPerExecution: MAX_CODE_MODE_TOOL_CALLS,
            maxOutputBytes: ctx.config.maxOutputBytes,
          },
          toolCount: tools.length,
          totalTools: registry.size,
          usage: {
            ts: 'const info = await gemination.local_info(); const files = await gemination.list_directory({ path: info.defaultCwd }); return { count: files.count };',
            python: 'info = gemination.local_info()\nfiles = gemination.list_directory(path=info["defaultCwd"])\nreturn {"count": files["count"]}',
          },
          tools,
        });
      }),
  );

  server.registerTool(
    "execute_code",
    {
      description:
        "Execute trusted TypeScript, JavaScript or Python locally with the host user’s privileges. Only run trusted code. Batch workspace operations via `gemination.<tool>(...)` and await all tool calls.",
      inputSchema: {
        language: z.enum(["ts", "js", "python"]).optional().default("ts"),
        code: z
          .string()
          .min(1)
          .max(MAX_CODE_MODE_CODE_BYTES)
          .refine((source) => Buffer.byteLength(source) <= MAX_CODE_MODE_CODE_BYTES, "Code exceeds the UTF-8 byte limit.")
          .describe(
            "Function body to execute. For ts/js, `await gemination.<tool>(args)` and `return` a JSON-serializable value. For python, call `gemination.<tool>(**kwargs)` or `gemination.<tool>(dict_args)` and `return` a JSON-serializable value.",
          ),
        timeoutMs: z.number().int().min(500).max(MAX_CODE_MODE_TIMEOUT_MS).optional(),
      },
      annotations: {
        readOnlyHint: false,
        destructiveHint: true,
        idempotentHint: false,
        openWorldHint: true,
      },
    },
    async ({ language, code, timeoutMs }) => {
      const result = await runTool("execute_code", `execute_code (${language}, ${code.length} chars)`, async () => {
        const effectiveTimeout = Math.min(timeoutMs ?? ctx.config.commandTimeoutMs, MAX_CODE_MODE_TIMEOUT_MS);
        const outcome = await executeTrustedCode(
          registry,
          language,
          code,
          effectiveTimeout,
          ctx.config.maxOutputBytes,
        );
        return {
          ...(outcome.ok ? {} : { isError: true }),
          content: [{ type: "text" as const, text: serializeOutcome(outcome, ctx.config.maxOutputBytes) }],
        };
      });
      // The audit wrapper masks secrets after serialization. A replacement
      // may expand the response or add literal newlines inside a JSON string.
      const part = result.content[0];
      if (ctx.config.shieldSecrets && part?.type === "text") {
        const text = part.text.replaceAll("\n", "\\n");
        if (text !== part.text || Buffer.byteLength(text) > ctx.config.maxOutputBytes) {
          try {
            part.text = serializeOutcome(JSON.parse(text), ctx.config.maxOutputBytes);
          } catch {
            return errorResult("The filtered code response could not be serialized.");
          }
        }
      }
      return result;
    },
  );
}
