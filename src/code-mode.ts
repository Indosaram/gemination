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

const BUN_SANDBOX_RUNNER = `
const realWrite = (line) => process.stdout.write(line + "\\n");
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

const readerTask = readLoop();

function callTool(tool, args) {
  const id = nextId++;
  return new Promise((resolve, reject) => {
    pending.set(id, { resolve, reject });
    realWrite(JSON.stringify({ type: "call", id, tool, args: args ?? {} }));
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
const MAX_LOGS = 200;
const MAX_LOG_BYTES = 32768;
function pushLog(prefix, args) {
  if (logs.length >= MAX_LOGS || logBytes >= MAX_LOG_BYTES) return;
  const text = args.map((a) => {
    if (typeof a === "string") return a;
    try { return JSON.stringify(a); } catch { return String(a); }
  }).join(" ");
  const line = prefix ? prefix + text : text;
  logBytes += line.length;
  logs.push(line);
}
const safeConsole = Object.freeze({
  log: (...args) => pushLog("", args),
  info: (...args) => pushLog("", args),
  warn: (...args) => pushLog("[warn] ", args),
  error: (...args) => pushLog("[error] ", args),
});

function safeSerialize(val) {
  if (val === undefined) return null;
  try {
    return JSON.parse(JSON.stringify(val));
  } catch {
    return String(val);
  }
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
    realWrite(JSON.stringify({ type: "done", ok: true, value: safeSerialize(value), logs }));
  } catch (err) {
    const message = err && typeof err === "object" && "message" in err ? String(err.message) : String(err);
    realWrite(JSON.stringify({ type: "done", ok: false, error: message, logs }));
  } finally {
    process.exit(0);
  }
})();
`;

const PYTHON_SANDBOX_RUNNER = `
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
        raise ImportError(f"Module '{name}' is blocked in code mode sandbox; use gemination.* tools instead")
    if name == "urllib" and fromlist and any(f != "parse" for f in fromlist):
        raise ImportError("Only urllib.parse is allowed in code mode sandbox")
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
    _rpc_out.write(json.dumps(obj, ensure_ascii=False, default=str) + "\\n")
    _rpc_out.flush()

def _rpc_call(tool, args):
    global _next_id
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
    capture = io.StringIO()
    sys.stdout = capture
    try:
        ns = {"__builtins__": _SAFE_BUILTINS}
        compiled = _builtins.compile(wrapped, "<gemination-code-mode>", "exec")
        _builtins.exec(compiled, ns, ns)
        value = ns["__gemination_user_main__"] (_GeminationProxy())
        raw_logs = [ln for ln in capture.getvalue().splitlines() if ln != ""]
        _rpc_write({"type": "done", "ok": True, "value": value, "logs": raw_logs[:200]})
    except Exception as exc:
        raw_logs = [ln for ln in capture.getvalue().splitlines() if ln != ""]
        _rpc_write({"type": "done", "ok": False, "error": f"{type(exc).__name__}: {exc}", "logs": raw_logs[:200]})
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

async function executeCodeInSandbox(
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
    spawnCmd = [pythonBin, "-I", "-u", "-c", PYTHON_SANDBOX_RUNNER];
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
    spawnCmd = [process.execPath, "--no-env-file", "--eval", BUN_SANDBOX_RUNNER];
    initialMessage = { type: "run", fnSource };
  }

  const sandboxDir = mkdtempSync(join(tmpdir(), "gemination-codemode-"));
  const proc = Bun.spawn(spawnCmd, {
    cwd: sandboxDir,
    env: buildSanitizedChildEnv(),
    stdin: "pipe",
    stdout: "pipe",
    stderr: "pipe",
  });

  let timedOut = false;
  let toolCalls = 0;
  let closed = false;

  const timer = setTimeout(() => {
    timedOut = true;
    killProcessGracefully(proc);
  }, timeoutMs);

  const sendToChild = (payload: Record<string, unknown>) => {
    if (closed) return;
    try {
      proc.stdin.write(`${JSON.stringify(payload)}\n`);
      proc.stdin.flush();
    } catch {
      // Child already exited.
    }
  };

  const handleRpcCall = async (id: number, toolName: string, rawArgs: unknown) => {
    toolCalls += 1;
    if (toolCalls > MAX_CODE_MODE_TOOL_CALLS) {
      sendToChild({
        type: "result",
        id,
        ok: false,
        error: `Tool call limit (${MAX_CODE_MODE_TOOL_CALLS}) exceeded in a single execute_code run.`,
      });
      return;
    }

    const spec = registry.get(toolName);
    if (!spec) {
      sendToChild({
        type: "result",
        id,
        ok: false,
        error: `Unknown tool "${toolName}". Call search_tools to list available gemination.* methods.`,
      });
      return;
    }

    try {
      const schema = z.object(spec.inputSchema);
      const parsedArgs = schema.parse(rawArgs && typeof rawArgs === "object" ? rawArgs : {});
      const callResult = await spec.handler(parsedArgs);
      const unwrapped = parseCallToolResult(callResult);
      if (unwrapped.ok) {
        sendToChild({ type: "result", id, ok: true, value: unwrapped.value });
      } else {
        sendToChild({ type: "result", id, ok: false, error: unwrapped.error });
      }
    } catch (err) {
      sendToChild({
        type: "result",
        id,
        ok: false,
        error: err instanceof Error ? err.message : String(err),
      });
    }
  };

  const stderrPromise = (async () => {
    const reader = proc.stderr.getReader();
    const dec = new TextDecoder();
    let out = "";
    try {
      while (true) {
        const { done, value } = await reader.read();
        if (done) break;
        if (out.length < 8192) {
          out += dec.decode(value, { stream: true });
        }
      }
    } catch {
      // Ignore stream abort on kill.
    }
    return out.trim();
  })();

  const stdoutPromise = (async (): Promise<{ ok: boolean; value?: unknown; error?: string; logs?: string[] } | null> => {
    let resultMsg: { ok: boolean; value?: unknown; error?: string; logs?: string[] } | null = null;
    const reader = proc.stdout.getReader();
    const dec = new TextDecoder();
    let buf = "";
    try {
      while (true) {
        const { done, value } = await reader.read();
        if (done) break;
        buf += dec.decode(value, { stream: true });
        let nl: number;
        while ((nl = buf.indexOf("\n")) !== -1) {
          const line = buf.slice(0, nl).trim();
          buf = buf.slice(nl + 1);
          if (!line) continue;
          let msg: Record<string, unknown>;
          try {
            msg = JSON.parse(line) as Record<string, unknown>;
          } catch {
            continue;
          }
          if (msg.type === "call" && typeof msg.id === "number" && typeof msg.tool === "string") {
            void handleRpcCall(msg.id, msg.tool, msg.args);
          } else if (msg.type === "done") {
            resultMsg = {
              ok: Boolean(msg.ok),
              value: msg.value,
              error: typeof msg.error === "string" ? msg.error : undefined,
              logs: Array.isArray(msg.logs) ? msg.logs.map((l) => String(l)) : [],
            };
          }
        }
      }
    } catch {
      // Ignore stream abort on kill.
    }
    return resultMsg;
  })();

  try {
    sendToChild(initialMessage);
    const [doneMessage] = await Promise.all([stdoutPromise, proc.exited]);
    const stderrText = await stderrPromise;
    closed = true;
    clearTimeout(timer);

    if (timedOut) {
      return {
        ok: false,
        language,
        logs: doneMessage?.logs ?? [],
        toolCalls,
        durationMs: Date.now() - started,
        error: `Code execution timed out after ${timeoutMs}ms.`,
      };
    }

    if (!doneMessage) {
      return {
        ok: false,
        language,
        logs: [],
        toolCalls,
        durationMs: Date.now() - started,
        error: stderrText || `Code runner exited unexpectedly (exitCode=${proc.exitCode}).`,
      };
    }

    const baseOutcome: ExecuteCodeOutcome = {
      ok: doneMessage.ok,
      language,
      value: doneMessage.value,
      logs: doneMessage.logs ?? [],
      toolCalls,
      durationMs: Date.now() - started,
      ...(doneMessage.error ? { error: doneMessage.error } : {}),
    };

    // Enforce maxOutputBytes on serialized result to keep Stateless HTTP responses bounded.
    const serialized = JSON.stringify(baseOutcome);
    if (Buffer.byteLength(serialized, "utf8") > maxOutputBytes) {
      const compactValue =
        typeof baseOutcome.value === "string"
          ? `${baseOutcome.value.slice(0, Math.floor(maxOutputBytes / 2))}... [truncated]`
          : JSON.stringify(baseOutcome.value).slice(0, Math.floor(maxOutputBytes / 2)) + "... [truncated]";
      return {
        ok: baseOutcome.ok,
        language,
        value: compactValue,
        logs: baseOutcome.logs.slice(0, 20),
        toolCalls,
        durationMs: baseOutcome.durationMs,
        ...(baseOutcome.error ? { error: baseOutcome.error } : {}),
        truncated: true,
      };
    }

    return baseOutcome;
  } finally {
    closed = true;
    clearTimeout(timer);
    try {
      proc.stdin.end();
    } catch {
      // Ignore.
    }
    rmSync(sandboxDir, { recursive: true, force: true });
  }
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
        "Execute multi-step Bun (TypeScript/JavaScript) or Python code in an isolated runner with typed RPC access to all Gemination workspace tools via `gemination.<tool>(...)`. Prefer batching reads, searches, transformations, and edits into a single execute_code call.",
      inputSchema: {
        language: z.enum(["ts", "js", "python"]).optional().default("ts"),
        code: z
          .string()
          .min(1)
          .max(MAX_CODE_MODE_CODE_BYTES)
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
    ({ language, code, timeoutMs }) =>
      runTool("execute_code", `execute_code (${language}, ${code.length} chars)`, async () => {
        const effectiveTimeout = Math.min(timeoutMs ?? ctx.config.commandTimeoutMs, MAX_CODE_MODE_TIMEOUT_MS);
        const outcome = await executeCodeInSandbox(
          registry,
          language,
          code,
          effectiveTimeout,
          ctx.config.maxOutputBytes,
        );
        if (!outcome.ok) {
          return {
            isError: true,
            content: [{ type: "text", text: JSON.stringify(outcome, null, 2) }],
          };
        }
        return jsonResult(outcome);
      }),
  );
}
