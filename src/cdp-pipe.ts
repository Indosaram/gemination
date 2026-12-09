import { spawn, type ChildProcess } from "node:child_process";
import { once } from "node:events";
import { Writable, Readable } from "node:stream";
import { z } from "zod";
import { browserEnvironment } from "./aside-environment.ts";
import { BrowserDriverError } from "./page-driver.ts";
import { browserProxyArguments, installBrowserProxyAuthentication, type ResolvedBrowserProxy } from "./browser-proxy.ts";

// CDP replies carry an id and result/error; events carry a method and params.
const message = z.union([
  z.object({ id: z.number(), result: z.unknown().optional(), error: z.object({ code: z.number() }).optional() }),
  z.object({ method: z.string(), sessionId: z.string().optional(), params: z.unknown().optional() }),
]);
export type ChromiumLaunch = { readonly executable: string; readonly profileDir: string; readonly headless: boolean; readonly proxy?: ResolvedBrowserProxy };
type Listener = (params: unknown) => void;
type Pending = { resolve(value: unknown): void; reject(reason: Error): void; readonly sessionId?: string };
const closed = () => new BrowserDriverError("browser_session_failed");

// Only the launched process inherits the two CDP descriptors. No discoverable
// socket, external target, browser stderr, prompt in argv, or profile inspection.
export class CdpPipe {
  private next = 1;
  private readonly pending = new Map<number, Pending>();
  private readonly listeners = new Map<string, Set<Listener>>();
  private readonly exit: Promise<void>;
  private ended = false;
  private failure?: BrowserDriverError;
  private closing?: Promise<void>;
  private proxyDispose?: () => void;
  private constructor(private readonly child: ChildProcess, private readonly input: Writable, output: Readable) {
    const exit = Promise.withResolvers<void>();
    this.exit = exit.promise;
    child.once("exit", () => { this.disconnect(); exit.resolve(); });
    child.once("error", () => { this.disconnect(); exit.resolve(); });
    input.on("error", () => this.disconnect());
    output.on("error", () => this.disconnect());
    output.once("end", () => this.disconnect());
    // setEncoding preserves multi-byte codepoints split between pipe reads.
    output.setEncoding("utf8");
    let buffer = "";
    output.on("data", (chunk: string) => {
      if (this.ended) return;
      buffer += chunk;
      for (let end; (end = buffer.indexOf("\0")) !== -1;) {
        const packet = buffer.slice(0, end);
        buffer = buffer.slice(end + 1);
        try { this.receive(message.parse(JSON.parse(packet))); }
        catch { this.disconnect(); return; } // A broken protocol stream cannot authorize another input.
      }
    });
  }
  static async launch(options: ChromiumLaunch, signal: AbortSignal): Promise<CdpPipe> {
    signal.throwIfAborted();
    const proxyArgs = browserProxyArguments(options.proxy);
    const child = spawn(options.executable, [
      `--user-data-dir=${options.profileDir}`, "--remote-debugging-pipe", "--enable-automation", "--no-first-run",
      "--no-default-browser-check", "--disable-background-networking", "--disable-component-update",
      "--window-size=1280,900", ...proxyArgs, ...(options.headless ? ["--headless=new"] : []), "about:blank",
    ], { env: browserEnvironment(), stdio: ["ignore", "ignore", "ignore", "pipe", "pipe"], windowsHide: options.headless });
    const input = child.stdio[3], output = child.stdio[4];
    if (!(input instanceof Writable) || !(output instanceof Readable)) {
      child.kill();
      throw new BrowserDriverError("browser_launch_failed", 69);
    }
    const connection = new CdpPipe(child, input, output);
    // A cold first start of Chrome has taken longer than 15 s on CI runners.
    // The driver's own deadline still bounds the whole request.
    const startup = AbortSignal.any([signal, AbortSignal.timeout(30_000)]);
    try {
      const ready = async () => {
        await connection.send("Browser.getVersion");
        if (options.proxy) {
          // A running profile must never turn this launch into an unverified URL
          // handoff. Check the actual pipe owner's argv, including loopback bypass.
          const result = z.object({ arguments: z.array(z.string()) }).parse(await connection.send("Browser.getBrowserCommandLine"));
          const required = ["--user-data-dir=" + options.profileDir, ...proxyArgs];
          if (required.some(argument => !result.arguments.includes(argument) || result.arguments.filter(value => value.split("=")[0] === argument.split("=")[0]).length !== 1)
              || result.arguments.some(argument => /^(?:--no-proxy-server|--proxy-auto-detect|--proxy-pac-url)(?:=|$)/.test(argument))) {
            throw new BrowserDriverError("browser_proxy_binding_mismatch", 69);
          }
          connection.proxyDispose = await installBrowserProxyAuthentication(connection, options.proxy);
        }
      };
      await Promise.race([ready(), once(startup, "abort").then(() => startup.throwIfAborted())]);
      return connection;
    } catch {
      await connection.close();
      signal.throwIfAborted();
      throw new BrowserDriverError("browser_launch_failed", 69);
    }
  }
  private disconnect() {
    this.ended = true;
    for (const operation of this.pending.values()) operation.reject(this.failure ?? closed());
    this.pending.clear();
    this.listeners.clear();
  }
  private receive(packet: z.infer<typeof message>) {
    if ("id" in packet) {
      const operation = this.pending.get(packet.id);
      if (!operation) return;
      this.pending.delete(packet.id);
      if (packet.error) operation.reject(closed()); // Never reflect browser-supplied diagnostics or page data.
      else operation.resolve(packet.result);
    } else {
      if (packet.method === "Target.detachedFromTarget") {
        const { sessionId } = z.object({ sessionId: z.string() }).parse(packet.params);
        for (const [id, op] of this.pending) if (op.sessionId === sessionId) { this.pending.delete(id); op.reject(closed()); }
      }
      for (const listener of this.listeners.get(`${packet.sessionId ?? ""}/${packet.method}`) ?? []) listener(packet.params);
    }
  }
  send(method: string, params: object = {}, sessionId?: string): Promise<unknown> {
    if (this.ended || (this.failure && method !== "Browser.close")) return Promise.reject(this.failure ?? closed());
    const id = this.next++;
    const operation = Promise.withResolvers<unknown>();
    this.pending.set(id, { ...operation, sessionId });
    this.input.write(JSON.stringify({ id, method, params, sessionId }) + "\0", error => { if (error) this.disconnect(); });
    return operation.promise;
  }
  on(sessionId: string, method: string, listener: Listener): () => void {
    const key = `${sessionId}/${method}`;
    const set = this.listeners.get(key) ?? new Set<Listener>();
    set.add(listener);
    this.listeners.set(key, set);
    return () => { set.delete(listener); if (!set.size) this.listeners.delete(key); };
  }
  fail(error: BrowserDriverError): void {
    this.failure ??= error;
    for (const operation of this.pending.values()) operation.reject(this.failure);
    this.pending.clear();
    // Keep the private transport alive long enough for Browser.close to flush
    // its profile; rejecting that close reply would destroy the pipe too soon.
    void this.close().catch(() => {});
  }
  waitForExit(): Promise<void> { return this.exit; }
  assertHealthy(): void { if (this.failure) throw this.failure; }
  close(): Promise<void> { return this.closing ??= this.closeProcess(); }
  private async closeProcess(): Promise<void> {
    // Chrome flushes its own profile on Browser.close. Bound that wait to the
    // gateway's cancellation grace; only this process is ours to terminate.
    let timer: NodeJS.Timeout | undefined;
    try {
      this.proxyDispose?.();
      if (!this.ended) void this.send("Browser.close").then(() => this.input.end(), () => this.input.destroy());
      timer = setTimeout(() => this.child.kill("SIGKILL"), 2_500);
      await this.exit;
    } finally {
      clearTimeout(timer);
      this.input.destroy();
    }
  }
}
