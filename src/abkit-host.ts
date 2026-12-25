import { spawn, type ChildProcess } from "node:child_process";
import { once } from "node:events";
import { realpathSync } from "node:fs";
import type { Readable, Writable } from "node:stream";
import { z } from "zod";
import { browserEnvironment } from "./aside-environment.ts";
import { BrowserDriverError } from "./page-driver.ts";

// ABHost takes frames of a 4-byte little-endian length and UTF-8 JSON on its
// standard input and answers on its standard output (its docs/protocol.md).
// Revision 2 is the protocol these calls were checked against.
const minimumRevision = 2;
// No answer this client asks for comes near this size; a larger length is a
// broken stream, not a frame to buffer.
const maxFrameBytes = 16 << 20;
const welcome = z.object({ welcome: z.object({ ops: z.array(z.string()), revision: z.number().int().optional() }) });
const answer = z.object({
  id: z.number(),
  browser: z.union([z.object({ ok: z.unknown() }), z.object({ error: z.object({ kind: z.string() }) })]),
});

export type AbkitLaunch = { readonly executable: string; readonly dataDir: string };
type Pending = { resolve(value: unknown): void; reject(reason: Error): void };

// An ABHost error, by its kind only: its message can quote the page.
export class AbkitError extends BrowserDriverError {
  constructor(readonly kind: string) { super("browser_session_failed"); }
}

const closed = () => new BrowserDriverError("browser_session_failed");

export class AbkitHost {
  private next = 1;
  private readonly pending = new Map<number, Pending>();
  private readonly greeted = Promise.withResolvers<z.infer<typeof welcome>["welcome"]>();
  private readonly exit: Promise<void>;
  private ended = false;
  private closing?: Promise<void>;
  private constructor(private readonly child: ChildProcess, private readonly input: Writable, output: Readable) {
    const exit = Promise.withResolvers<void>();
    this.exit = exit.promise;
    // Only launch waits for the greeting; a host that ends first rejects it.
    this.greeted.promise.catch(() => {});
    child.once("exit", () => { this.disconnect(); exit.resolve(); });
    child.once("error", () => { this.disconnect(); exit.resolve(); });
    input.on("error", () => this.disconnect());
    output.on("error", () => this.disconnect());
    output.once("end", () => this.disconnect());
    // Chunks are joined once a whole frame has arrived, so a large frame is
    // copied once rather than on every chunk.
    let chunks: Buffer[] = [];
    let size = 0;
    output.on("data", (chunk: Buffer) => {
      if (this.ended) return;
      chunks.push(chunk);
      size += chunk.length;
      while (size >= 4) {
        if (chunks[0]!.length < 4) chunks = [Buffer.concat(chunks, size)];
        const length = chunks[0]!.readUInt32LE(0);
        if (length > maxFrameBytes) return this.disconnect();
        if (size < 4 + length) return;
        const buffer = chunks.length === 1 ? chunks[0]! : Buffer.concat(chunks, size);
        const frame = buffer.subarray(4, 4 + length);
        const rest = buffer.subarray(4 + length);
        chunks = rest.length ? [rest] : [];
        size = rest.length;
        try { this.receive(JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(frame))); }
        catch { return this.disconnect(); } // A broken protocol stream cannot authorize another input.
      }
    });
  }

  // Clients start the engine from its real path, so a running host keeps its
  // own version's helpers when an update moves the engine's link.
  static async launch(options: AbkitLaunch, signal: AbortSignal, hello: object = {}): Promise<AbkitHost> {
    signal.throwIfAborted();
    let executable: string;
    try { executable = realpathSync(options.executable); }
    catch { throw new BrowserDriverError("browser_launch_failed", 69); }
    const child = spawn(executable, ["--data-dir", options.dataDir], { env: browserEnvironment(), stdio: ["pipe", "pipe", "ignore"], windowsHide: true });
    const host = new AbkitHost(child, child.stdin!, child.stdout!);
    // A first start loads the engine's libraries; the driver's own deadline
    // still bounds the whole request.
    const startup = AbortSignal.any([signal, AbortSignal.timeout(30_000)]);
    try {
      host.write({ hello });
      const greeting = await Promise.race([host.greeted.promise, once(startup, "abort").then(() => startup.throwIfAborted())]);
      if (!greeting || (greeting.revision ?? 0) < minimumRevision || !greeting.ops.includes("browser")) throw closed();
      return host;
    } catch {
      await host.close();
      signal.throwIfAborted();
      throw new BrowserDriverError("browser_launch_failed", 69);
    }
  }

  private write(value: unknown) {
    const payload = Buffer.from(JSON.stringify(value), "utf8");
    const header = Buffer.alloc(4);
    header.writeUInt32LE(payload.length, 0);
    this.input.write(Buffer.concat([header, payload]), error => { if (error) this.disconnect(); });
  }

  private receive(frame: unknown) {
    const greeting = welcome.safeParse(frame);
    if (greeting.success) return this.greeted.resolve(greeting.data.welcome);
    const reply = answer.parse(frame);
    const operation = this.pending.get(reply.id);
    if (!operation) return;
    this.pending.delete(reply.id);
    if ("error" in reply.browser) operation.reject(new AbkitError(reply.browser.error.kind));
    else operation.resolve(reply.browser.ok);
  }

  private disconnect() {
    this.ended = true;
    this.greeted.reject(closed());
    for (const operation of this.pending.values()) operation.reject(closed());
    this.pending.clear();
  }

  call(op: string, fields: object = {}): Promise<unknown> {
    if (this.ended) return Promise.reject(closed());
    const id = this.next++;
    const operation = Promise.withResolvers<unknown>();
    this.pending.set(id, operation);
    this.write({ id, browser: { ...fields, op } });
    return operation.promise;
  }

  // The host closes every block and exits once its input ends. Only this
  // process is ours to terminate if it does not.
  close(): Promise<void> { return this.closing ??= this.shutdown(); }
  private async shutdown(): Promise<void> {
    let timer: NodeJS.Timeout | undefined;
    try {
      this.input.end();
      timer = setTimeout(() => this.child.kill("SIGKILL"), 2_500);
      await this.exit;
    } finally {
      clearTimeout(timer);
      this.input.destroy();
    }
  }
}
