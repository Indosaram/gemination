import { isIP } from "node:net";
import { z } from "zod";
import { BrowserDriverError } from "./page-driver.ts";
import { ProviderError } from "./provider-release.ts";

type Environment = Readonly<Record<string, string | undefined>>;
const invalidProxy = "Choose one HTTP, HTTPS or SOCKS5 proxy server without credentials, paths or bypass rules.";
const invalidCredentials = "Proxy credentials require nonempty username and password environment references; SOCKS5 authentication is not supported by Chromium.";
const ports = { "http:": "80", "https:": "443", "socks5:": "1080" } as const;

// Use one endpoint, never a PAC script, a proxy list, or a DIRECT fallback.
// Explicit ports keep the Go and TypeScript binding identities identical.
export function normalizeBrowserProxyServer(input: string): string {
  const match = /^(https?|socks5):\/\/(\[[0-9a-fA-F:.]+\]|[a-zA-Z0-9.-]+)(?::([0-9]+))?\/?$/i.exec(input);
  if (!match || input.length > 2048) throw new ProviderError(invalidProxy);
  const url = URL.parse(input);
  if (!url || !(url.protocol in ports) || url.username || url.password || url.search || url.hash || (url.pathname && url.pathname !== "/")) throw new ProviderError(invalidProxy);
  const rawHost = match[2].toLowerCase();
  const host = url.hostname.toLowerCase();
  // WHATWG URL accepts abbreviated/hex IPv4. Refuse those ambiguous spellings.
  if (!rawHost.startsWith("[") && host !== rawHost) throw new ProviderError(invalidProxy);
  if (rawHost.startsWith("[")) {
    if (isIP(host.slice(1, -1)) !== 6) throw new ProviderError(invalidProxy);
  } else if (!host.split(".").every((label, index, labels) => (index === labels.length - 1 && label === "") || /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/.test(label))) {
    throw new ProviderError(invalidProxy);
  }
  const port = match[3] === undefined ? Number(ports[url.protocol as keyof typeof ports]) : Number(match[3]);
  const canonicalHost = host.endsWith(".") ? host.slice(0, -1) : host;
  if (!Number.isSafeInteger(port) || port < 1 || port > 65535 || canonicalHost.length > 253) throw new ProviderError(invalidProxy);
  return url.protocol + "//" + canonicalHost + ":" + port;
}

const server = z.string().transform((input, ctx) => {
  try { return normalizeBrowserProxyServer(input); }
  catch { ctx.addIssue({ code: "custom", message: invalidProxy }); return z.NEVER; }
});
const reference = z.string().regex(/^[A-Za-z_][A-Za-z0-9_]*$/).max(128);
export const browserProxyConfigSchema = z.object({
  server,
  usernameEnv: reference.optional(),
  passwordEnv: reference.optional(),
}).strict().superRefine((proxy, ctx) => {
  if ((proxy.usernameEnv === undefined) !== (proxy.passwordEnv === undefined) || (proxy.server.startsWith("socks5:") && proxy.usernameEnv !== undefined)) {
    ctx.addIssue({ code: "custom", message: invalidCredentials });
  }
});
export type BrowserProxyConfig = z.input<typeof browserProxyConfigSchema>;
const credential = z.string().min(1).max(4096).refine(value => Buffer.byteLength(value) <= 4096 && !/[\x00-\x1f\x7f]/.test(value));
const resolvedProxySchema = z.object({
  server,
  credentials: z.object({ username: credential, password: credential }).strict().optional(),
}).strict().superRefine((proxy, ctx) => {
  if (proxy.credentials && proxy.server.startsWith("socks5:")) ctx.addIssue({ code: "custom", message: invalidCredentials });
});
export type ResolvedBrowserProxy = z.infer<typeof resolvedProxySchema>;

function checkedProxy(value: unknown): ResolvedBrowserProxy {
  const parsed = resolvedProxySchema.safeParse(value);
  if (!parsed.success) throw new ProviderError("Invalid browser proxy binding. " + invalidCredentials);
  return parsed.data;
}

export function resolveBrowserProxy(config: BrowserProxyConfig, environment: Environment = process.env): ResolvedBrowserProxy {
  const parsed = browserProxyConfigSchema.safeParse(config);
  if (!parsed.success) throw new ProviderError(invalidProxy + " " + invalidCredentials);
  const { server, usernameEnv, passwordEnv } = parsed.data;
  return checkedProxy({ server, ...(usernameEnv && passwordEnv ? { credentials: { username: environment[usernameEnv], password: environment[passwordEnv] } } : {}) });
}

export function browserProxyFromEnv(environment: Environment = process.env): ResolvedBrowserProxy | undefined {
  const server = environment.GEMINATION_BROWSER_PROXY_SERVER;
  const username = environment.GEMINATION_BROWSER_PROXY_USERNAME;
  const password = environment.GEMINATION_BROWSER_PROXY_PASSWORD;
  if (server === undefined && username === undefined && password === undefined) return undefined;
  return checkedProxy({ server, ...(username === undefined && password === undefined ? {} : { credentials: { username, password } }) });
}

// Only the selected binding crosses into its driver. Chromium's own environment
// remains browserEnvironment(), so none of these secrets reaches the browser env.
export function browserProxyEnvironment(proxy?: ResolvedBrowserProxy): Record<string, string> {
  if (!proxy) return {};
  const checked = checkedProxy(proxy);
  return {
    GEMINATION_BROWSER_PROXY_SERVER: checked.server,
    ...(checked.credentials ? {
      GEMINATION_BROWSER_PROXY_USERNAME: checked.credentials.username,
      GEMINATION_BROWSER_PROXY_PASSWORD: checked.credentials.password,
    } : {}),
  };
}

export function browserProxyArguments(proxy?: ResolvedBrowserProxy): string[] {
  if (!proxy) return [];
  return [
    "--proxy-server=" + checkedProxy(proxy).server,
    "--proxy-bypass-list=<-loopback>",
    "--disable-quic",
    "--force-webrtc-ip-handling-policy=disable_non_proxied_udp",
  ];
}

type ProxyPipe = {
  send(method: string, params?: object, sessionId?: string): Promise<unknown>;
  on(sessionId: string, method: string, listener: (params: unknown) => void): () => void;
  fail(error: BrowserDriverError): void;
};
const attachedTarget = z.object({ sessionId: z.string(), targetInfo: z.object({ targetId: z.string(), type: z.string() }), waitingForDebugger: z.boolean() });
const authRequired = z.object({ requestId: z.string(), authChallenge: z.object({ source: z.string().optional(), origin: z.string() }) });
const requestId = z.object({ requestId: z.string() });
const sessionId = z.object({ sessionId: z.string() });
const networkTargets = new Set(["page", "iframe", "worker", "service_worker", "shared_worker", "background_page", "webview"]);

// Authentication stays in Chrome's network stack: never add a proxy password
// to page headers. Auto-attach before resuming new targets covers login popups,
// OOPIFs and workers as well as the tab the page driver happens to control.
export async function installBrowserProxyAuthentication(pipe: ProxyPipe, proxy: ResolvedBrowserProxy): Promise<() => void> {
  const checked = checkedProxy(proxy);
  const sessions = new Map<string, (() => void)[]>();
  const owners = new Map<string, { sessionId: string; ready: Promise<void> }>();
  const pending = new Set<Promise<void>>();
  let disposed = false;
  let failed = false;
  let attempts = 0;
  const fail = () => {
    if (!disposed && !failed) { failed = true; pipe.fail(new BrowserDriverError("browser_proxy_auth_failed")); }
  };
  const drop = (id: string) => {
    for (const remove of sessions.get(id) ?? []) remove();
    sessions.delete(id);
    for (const [target, owner] of owners) if (owner.sessionId === id) owners.delete(target);
  };
  const dispose = () => { disposed = true; for (const id of sessions.keys()) drop(id); };
  const matchesProxy = (origin: string) => {
    try { return normalizeBrowserProxyServer(origin) === checked.server; }
    catch { return false; }
  };
  const listen = (id: string) => {
    const cleanup: (() => void)[] = [];
    sessions.set(id, cleanup);
    cleanup.push(pipe.on(id, "Target.detachedFromTarget", raw => { const parsed = sessionId.safeParse(raw); if (parsed.success) drop(parsed.data.sessionId); else fail(); }));
    cleanup.push(pipe.on(id, "Target.attachedToTarget", raw => {
      const parsed = attachedTarget.safeParse(raw);
      if (!parsed.success) { fail(); return; }
      const target = parsed.data;
      if (disposed || sessions.has(target.sessionId)) return;
      const task = initialize(target).catch(() => { if (sessions.has(target.sessionId)) fail(); });
      pending.add(task);
      void task.finally(() => pending.delete(task));
    }));
    return cleanup;
  };
  const initialize = async (target: z.infer<typeof attachedTarget>) => {
    const id = target.sessionId;
    // The page driver attaches its own session after our auto-attach. A target
    // must have only one Fetch auth owner even when several CDP clients use it.
    const owner = owners.get(target.targetInfo.targetId);
    if (owner) {
      await owner.ready;
      if (target.waitingForDebugger) await pipe.send("Runtime.runIfWaitingForDebugger", {}, id);
      return;
    }
    const ready = Promise.withResolvers<void>();
    void ready.promise.catch(() => {});
    owners.set(target.targetInfo.targetId, { sessionId: id, ready: ready.promise });
    try {
      const cleanup = listen(id);
      if (networkTargets.has(target.targetInfo.type)) {
        const authenticated = new Set<string>();
        cleanup.push(pipe.on(id, "Fetch.requestPaused", raw => {
          const parsed = requestId.safeParse(raw);
          if (!parsed.success) { fail(); return; }
          // Closing a tab can race its last favicon or cancelled request.
          void pipe.send("Fetch.continueRequest", { requestId: parsed.data.requestId }, id).catch(() => {});
        }));
        cleanup.push(pipe.on(id, "Fetch.authRequired", raw => {
          const parsed = authRequired.safeParse(raw);
          if (!parsed.success) { fail(); return; }
          const { requestId, authChallenge } = parsed.data;
          const isProxy = authChallenge.source === "Proxy";
          const provide = isProxy && matchesProxy(authChallenge.origin) && checked.credentials && !failed && !authenticated.has(requestId) && attempts < 64;
          if (provide) { authenticated.add(requestId); attempts++; }
          const response = provide ? { response: "ProvideCredentials", ...checked.credentials } : { response: "CancelAuth" };
          void pipe.send("Fetch.continueWithAuth", { requestId, authChallengeResponse: response }, id).then(() => {
            if (isProxy && !provide) fail();
          }, () => { if (sessions.has(id)) fail(); });
        }));
        await pipe.send("Fetch.enable", { patterns: [{ urlPattern: "*" }], handleAuthRequests: true }, id);
        await pipe.send("Target.setAutoAttach", { autoAttach: true, waitForDebuggerOnStart: true, flatten: true }, id);
      }
      if (target.waitingForDebugger) await pipe.send("Runtime.runIfWaitingForDebugger", {}, id);
      ready.resolve();
    } catch (error) { ready.reject(error); throw error; }
  };
  try {
    listen("");
    await pipe.send("Target.setAutoAttach", { autoAttach: true, waitForDebuggerOnStart: true, flatten: true });
    while (pending.size) await Promise.all(pending);
    if (failed) throw new BrowserDriverError("browser_proxy_auth_failed");
    return dispose;
  } catch (error) { dispose(); throw error; }
}
