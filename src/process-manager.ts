import { randomBytes } from "node:crypto";
import { killProcessGracefully, resolveShellCommand } from "./platform.ts";
import { buildSanitizedChildEnv } from "./security.ts";
import type { ManagedProcessInfo } from "./types.ts";

const MAX_CONCURRENT_PROCESSES = 16;
const MAX_STREAM_BUFFER_BYTES = 512 * 1024;
const DEFAULT_POLL_BYTES = 32 * 1024;
const MIN_WAIT_TIMEOUT_MS = 500;
const MAX_WAIT_TIMEOUT_MS = 115_000;
const DEFAULT_WAIT_TIMEOUT_MS = 30_000;
const MAX_WAIT_PATTERN_LENGTH = 512;
const EXIT_DRAIN_GRACE_MS = 100;

export interface WaitProcessOptions {
  timeoutMs?: number;
  untilPattern?: string;
  stdoutOffset?: number;
  stderrOffset?: number;
  maxBytes?: number;
}

export type WaitProcessReason = "exited" | "pattern_matched" | "timeout";

export interface WaitProcessResult {
  info: ManagedProcessInfo;
  stdoutChunk: string;
  stderrChunk: string;
  nextStdoutOffset: number;
  nextStderrOffset: number;
  waitReason: WaitProcessReason;
  matchedPattern?: string;
}

type ProcessEvent = "stdout" | "stderr" | "exit";
type ProcessEventListener = (event: ProcessEvent) => void;

interface StreamBuffer {
  chunks: Uint8Array[];
  bufferBytes: number;
  baseOffset: number;
  totalBytes: number;
  truncated: boolean;
}

interface ManagedEntry {
  id: string;
  proc: ReturnType<typeof Bun.spawn>;
  command: string;
  cwd: string;
  status: "running" | "exited" | "killed";
  exitCode: number | null;
  signal: string | null;
  startedAt: string;
  endedAt?: string;
  stdout: StreamBuffer;
  stderr: StreamBuffer;
  listeners: Set<ProcessEventListener>;
  stdoutDrained: Promise<void>;
  stderrDrained: Promise<void>;
  exitSettled: Promise<void>;
  exitedAndDrained: boolean;
}

function createStreamBuffer(): StreamBuffer {
  return {
    chunks: [],
    bufferBytes: 0,
    baseOffset: 0,
    totalBytes: 0,
    truncated: false,
  };
}

function appendStreamChunk(buf: StreamBuffer, chunk: Uint8Array): void {
  if (chunk.byteLength === 0) return;
  buf.chunks.push(chunk);
  buf.bufferBytes += chunk.byteLength;
  buf.totalBytes += chunk.byteLength;

  while (buf.bufferBytes > MAX_STREAM_BUFFER_BYTES && buf.chunks.length > 0) {
    const oldest = buf.chunks[0]!;
    const excess = buf.bufferBytes - MAX_STREAM_BUFFER_BYTES;
    if (oldest.byteLength <= excess) {
      buf.chunks.shift();
      buf.bufferBytes -= oldest.byteLength;
      buf.baseOffset += oldest.byteLength;
      buf.truncated = true;
    } else {
      buf.chunks[0] = oldest.subarray(excess);
      buf.bufferBytes -= excess;
      buf.baseOffset += excess;
      buf.truncated = true;
    }
  }
}

function readStreamSlice(
  buf: StreamBuffer,
  requestedOffset = 0,
  maxBytes = DEFAULT_POLL_BYTES,
): { text: string; nextOffset: number } {
  const effectiveStart = Math.max(buf.baseOffset, requestedOffset);
  if (effectiveStart >= buf.totalBytes || buf.bufferBytes === 0) {
    return { text: "", nextOffset: buf.totalBytes };
  }

  const limit = Math.max(1, Math.min(maxBytes, MAX_STREAM_BUFFER_BYTES));
  const combined = new Uint8Array(buf.bufferBytes);
  let pos = 0;
  for (const chunk of buf.chunks) {
    combined.set(chunk, pos);
    pos += chunk.byteLength;
  }

  const relativeStart = effectiveStart - buf.baseOffset;
  const relativeEnd = Math.min(combined.byteLength, relativeStart + limit);
  const slice = combined.subarray(relativeStart, relativeEnd);
  return {
    text: new TextDecoder("utf-8", { fatal: false }).decode(slice),
    nextOffset: buf.baseOffset + relativeEnd,
  };
}

function compileSafeWaitPattern(untilPattern: string): RegExp {
  if (untilPattern.length === 0) {
    throw new Error("Invalid untilPattern: pattern must not be empty");
  }
  if (untilPattern.length > MAX_WAIT_PATTERN_LENGTH) {
    throw new Error(
      `Invalid untilPattern: length ${untilPattern.length} exceeds maximum of ${MAX_WAIT_PATTERN_LENGTH} characters`,
    );
  }
  const groupStack: Array<{ quantified: boolean }> = [];
  let inClass = false;
  let classStart = false;
  let lastClosedGroup: { quantified: boolean } | null = null;
  let i = 0;

  while (i < untilPattern.length) {
    const ch = untilPattern[i] ?? "";
    if (ch === "\\") {
      const next = untilPattern[i + 1] ?? "";
      if (!inClass && next >= "1" && next <= "9") {
        throw new Error(`Invalid untilPattern regex "${untilPattern}": backreferences are not allowed`);
      }
      lastClosedGroup = null;
      i += 2;
      continue;
    }
    if (inClass) {
      if (ch === "]" && !classStart) {
        inClass = false;
      }
      classStart = false;
      i += 1;
      continue;
    }
    if (ch === "[") {
      inClass = true;
      classStart = true;
      lastClosedGroup = null;
      i += 1;
      continue;
    }
    if (ch === "(") {
      groupStack.push({ quantified: false });
      lastClosedGroup = null;
      i += 1;
      continue;
    }
    if (ch === ")") {
      lastClosedGroup = groupStack.pop() ?? null;
      if (lastClosedGroup?.quantified && groupStack.length > 0) {
        const outer = groupStack[groupStack.length - 1];
        if (outer) outer.quantified = true;
      }
      i += 1;
      continue;
    }
    const isBraceQuantifier = ch === "{" && /^\{\d+,(?:\d+)?\}/.test(untilPattern.slice(i));
    if (ch === "+" || ch === "*" || isBraceQuantifier) {
      if (lastClosedGroup?.quantified) {
        throw new Error(
          `Invalid untilPattern regex "${untilPattern}": nested repetition quantifiers are not allowed`,
        );
      }
      for (const frame of groupStack) {
        frame.quantified = true;
      }
      lastClosedGroup = null;
      if (isBraceQuantifier) {
        const end = untilPattern.indexOf("}", i);
        i = end >= i ? end + 1 : i + 1;
      } else {
        i += 1;
      }
      if (untilPattern[i] === "?") i += 1;
      continue;
    }
    lastClosedGroup = null;
    i += 1;
  }

  try {
    return new RegExp(untilPattern);
  } catch (err) {
    throw new Error(
      `Invalid untilPattern regex "${untilPattern}": ${err instanceof Error ? err.message : String(err)}`,
    );
  }
}

function clampWaitTimeout(timeoutMs?: number): number {
  if (timeoutMs === undefined || Number.isNaN(timeoutMs)) {
    return DEFAULT_WAIT_TIMEOUT_MS;
  }
  if (!Number.isFinite(timeoutMs)) {
    return timeoutMs > 0 ? MAX_WAIT_TIMEOUT_MS : MIN_WAIT_TIMEOUT_MS;
  }
  return Math.max(MIN_WAIT_TIMEOUT_MS, Math.min(MAX_WAIT_TIMEOUT_MS, Math.trunc(timeoutMs)));
}

function waitForStreamsDrain(
  stdoutDrained: Promise<void>,
  stderrDrained: Promise<void>,
  graceMs = EXIT_DRAIN_GRACE_MS,
): Promise<void> {
  return new Promise<void>((resolve) => {
    let settled = false;
    const finish = () => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve();
    };
    const timer = setTimeout(finish, graceMs);
    void Promise.all([stdoutDrained, stderrDrained]).then(finish, finish);
  });
}

async function drainReadable(
  stream: ReadableStream<Uint8Array> | number | undefined | null,
  target: StreamBuffer,
  onChunk?: () => void,
): Promise<void> {
  if (!stream || typeof stream === "number") return;
  const reader = stream.getReader();
  try {
    while (true) {
      const { value, done } = await reader.read();
      if (done) break;
      if (value && value.byteLength > 0) {
        appendStreamChunk(target, value);
        onChunk?.();
      }
    }
  } catch {
    // Stream closed or terminated.
  } finally {
    reader.releaseLock();
  }
}

export class ProcessManager {
  private readonly entries = new Map<string, ManagedEntry>();

  private pruneFinishedIfFull(): void {
    const runningCount = Array.from(this.entries.values()).filter((e) => e.status === "running").length;
    if (runningCount >= MAX_CONCURRENT_PROCESSES) {
      throw new Error(`Maximum concurrent managed processes (${MAX_CONCURRENT_PROCESSES}) reached`);
    }
    if (this.entries.size >= MAX_CONCURRENT_PROCESSES * 2) {
      for (const [id, entry] of this.entries) {
        if (entry.status !== "running") {
          this.entries.delete(id);
          if (this.entries.size < MAX_CONCURRENT_PROCESSES * 2) break;
        }
      }
    }
  }

  private toInfo(entry: ManagedEntry): ManagedProcessInfo {
    return {
      id: entry.id,
      pid: entry.proc.pid,
      command: entry.command,
      cwd: entry.cwd,
      status: entry.status,
      exitCode: entry.exitCode,
      signal: entry.signal,
      startedAt: entry.startedAt,
      endedAt: entry.endedAt,
      stdoutBytes: entry.stdout.totalBytes,
      stderrBytes: entry.stderr.totalBytes,
      truncated: entry.stdout.truncated || entry.stderr.truncated,
    };
  }

  private notifyListeners(entry: ManagedEntry, event: ProcessEvent): void {
    for (const listener of entry.listeners) {
      try {
        listener(event);
      } catch {
        // Isolate individual waiter callback failures.
      }
    }
  }

  start(command: string, cwd: string): ManagedProcessInfo {
    this.pruneFinishedIfFull();
    const id = `proc_${randomBytes(6).toString("hex")}`;
    const useProcessGroup = process.platform !== "win32";
    const proc = Bun.spawn(resolveShellCommand(command), {
      cwd,
      stdout: "pipe",
      stderr: "pipe",
      env: buildSanitizedChildEnv(),
      detached: useProcessGroup,
    });

    const entry: ManagedEntry = {
      id,
      proc,
      command,
      cwd,
      status: "running",
      exitCode: null,
      signal: null,
      startedAt: new Date().toISOString(),
      stdout: createStreamBuffer(),
      stderr: createStreamBuffer(),
      listeners: new Set<ProcessEventListener>(),
      stdoutDrained: Promise.resolve(),
      stderrDrained: Promise.resolve(),
      exitSettled: Promise.resolve(),
      exitedAndDrained: false,
    };
    this.entries.set(id, entry);

    entry.stdoutDrained = drainReadable(proc.stdout, entry.stdout, () => this.notifyListeners(entry, "stdout"));
    entry.stderrDrained = drainReadable(proc.stderr, entry.stderr, () => this.notifyListeners(entry, "stderr"));
    entry.exitSettled = proc.exited.then(async (code) => {
      if (entry.status === "running") {
        entry.status = "exited";
      }
      entry.exitCode = code;
      entry.endedAt = new Date().toISOString();
      await waitForStreamsDrain(entry.stdoutDrained, entry.stderrDrained, EXIT_DRAIN_GRACE_MS);
      entry.exitedAndDrained = true;
      this.notifyListeners(entry, "exit");
    });

    return this.toInfo(entry);
  }

  async wait(id: string, options: WaitProcessOptions = {}): Promise<WaitProcessResult> {
    const entry = this.entries.get(id);
    if (!entry) {
      throw new Error(`Unknown process id: ${id}`);
    }

    const timeoutMs = clampWaitTimeout(options.timeoutMs);
    const stdoutOffset = options.stdoutOffset ?? 0;
    const stderrOffset = options.stderrOffset ?? 0;
    const maxBytes = options.maxBytes ?? DEFAULT_POLL_BYTES;

    const untilPattern = options.untilPattern;
    const pattern = untilPattern !== undefined ? compileSafeWaitPattern(untilPattern) : undefined;

    const buildResult = (waitReason: WaitProcessReason): WaitProcessResult => {
      const stdoutSlice = readStreamSlice(entry.stdout, stdoutOffset, maxBytes);
      const stderrSlice = readStreamSlice(entry.stderr, stderrOffset, maxBytes);
      const result: WaitProcessResult = {
        info: this.toInfo(entry),
        stdoutChunk: stdoutSlice.text,
        stderrChunk: stderrSlice.text,
        nextStdoutOffset: stdoutSlice.nextOffset,
        nextStderrOffset: stderrSlice.nextOffset,
        waitReason,
      };
      if (waitReason === "pattern_matched" && untilPattern !== undefined) {
        result.matchedPattern = untilPattern;
      }
      return result;
    };

    let checkedStdoutTotal = -1;
    let checkedStderrTotal = -1;
    const matchesStream = (stream: "stdout" | "stderr"): boolean => {
      if (!pattern) return false;
      if (stream === "stdout") {
        if (entry.stdout.totalBytes === checkedStdoutTotal) return false;
        checkedStdoutTotal = entry.stdout.totalBytes;
        return pattern.test(readStreamSlice(entry.stdout, stdoutOffset, MAX_STREAM_BUFFER_BYTES).text);
      }
      if (entry.stderr.totalBytes === checkedStderrTotal) return false;
      checkedStderrTotal = entry.stderr.totalBytes;
      return pattern.test(readStreamSlice(entry.stderr, stderrOffset, MAX_STREAM_BUFFER_BYTES).text);
    };
    const matchesAnyStream = (): boolean => matchesStream("stdout") || matchesStream("stderr");

    if (entry.exitCode !== null && !entry.exitedAndDrained) {
      await entry.exitSettled;
    }

    if (matchesAnyStream()) {
      return buildResult("pattern_matched");
    }

    if (entry.exitedAndDrained) {
      return buildResult("exited");
    }

    let listener: ProcessEventListener | undefined;
    let timer: ReturnType<typeof setTimeout> | undefined;

    try {
      const waitReason = await new Promise<WaitProcessReason>((resolve) => {
        let settled = false;
        const finish = (reason: WaitProcessReason) => {
          if (settled) return;
          settled = true;
          resolve(reason);
        };

        listener = (event: ProcessEvent) => {
          if (event === "stdout" || event === "stderr") {
            if (matchesStream(event)) {
              finish("pattern_matched");
            }
          } else if (event === "exit") {
            if (matchesAnyStream()) {
              finish("pattern_matched");
            } else {
              finish("exited");
            }
          }
        };

        entry.listeners.add(listener);
        timer = setTimeout(() => finish("timeout"), timeoutMs);
      });

      return buildResult(waitReason);
    } finally {
      if (listener) {
        entry.listeners.delete(listener);
      }
      if (timer !== undefined) {
        clearTimeout(timer);
      }
    }
  }

  getListenerCount(id: string): number {
    return this.entries.get(id)?.listeners.size ?? 0;
  }

  poll(
    id: string,
    stdoutOffset = 0,
    stderrOffset = 0,
    maxBytes = DEFAULT_POLL_BYTES,
  ): {
    info: ManagedProcessInfo;
    stdoutChunk: string;
    stderrChunk: string;
    nextStdoutOffset: number;
    nextStderrOffset: number;
  } {
    const entry = this.entries.get(id);
    if (!entry) {
      throw new Error(`Unknown process id: ${id}`);
    }
    const stdoutSlice = readStreamSlice(entry.stdout, stdoutOffset, maxBytes);
    const stderrSlice = readStreamSlice(entry.stderr, stderrOffset, maxBytes);
    return {
      info: this.toInfo(entry),
      stdoutChunk: stdoutSlice.text,
      stderrChunk: stderrSlice.text,
      nextStdoutOffset: stdoutSlice.nextOffset,
      nextStderrOffset: stderrSlice.nextOffset,
    };
  }

  stop(id: string, force = false): ManagedProcessInfo {
    const entry = this.entries.get(id);
    if (!entry) {
      throw new Error(`Unknown process id: ${id}`);
    }
    if (entry.exitCode === null && (entry.status === "running" || (force && entry.status === "killed"))) {
      const sig = force ? "SIGKILL" : "SIGTERM";
      entry.signal = sig;
      entry.status = "killed";
      killProcessGracefully(entry.proc, force, process.platform, {
        processGroup: process.platform !== "win32",
      });
      entry.endedAt ??= new Date().toISOString();
    }
    return this.toInfo(entry);
  }

  list(): ManagedProcessInfo[] {
    return Array.from(this.entries.values()).map((entry) => this.toInfo(entry));
  }

  stopAll(): void {
    const useProcessGroup = process.platform !== "win32";
    for (const entry of this.entries.values()) {
      if (entry.exitCode === null && entry.status !== "exited") {
        killProcessGracefully(entry.proc, true, process.platform, {
          processGroup: useProcessGroup,
        });
        entry.status = "killed";
        entry.signal = "SIGKILL";
        entry.endedAt ??= new Date().toISOString();
      }
    }
  }
}
