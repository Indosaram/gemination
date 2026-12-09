import { expect, spyOn, test } from "bun:test";
import * as childProcess from "node:child_process";
import { createHash, X509Certificate } from "node:crypto";
import { mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { createConnection, createServer, type Server, type Socket } from "node:net";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { createServer as createTlsServer } from "node:tls";
import { z } from "zod";
import { CdpPipe, type ChromiumLaunch } from "../src/cdp-pipe.ts";
import { family, findChromium } from "../src/chromium-settings.ts";
import { removeMockCliDir } from "./helpers/mock-cli.ts";

type Headers = Record<string, string>;
type Request = { method: string; target: string; headers: Headers };
type TlsFixture = { key: Buffer; cert: Buffer };
const fixtureText = "gemination-local-proxy-fixture";

// These are actual TCP/TLS fixtures. Fetch.fulfillRequest would bypass the
// browser's proxy resolution and therefore cannot establish this contract.
function readHeader(socket: Socket, handle: (request: Request, remainder: Buffer) => void) {
  let buffered = Buffer.alloc(0);
  const data = (chunk: Buffer) => {
    buffered = Buffer.concat([buffered, chunk]);
    if (buffered.length > 32_768) { socket.destroy(); return; }
    const end = buffered.indexOf("\r\n\r\n");
    if (end < 0) return;
    socket.off("data", data);
    socket.pause();
    const [line, ...fields] = buffered.subarray(0, end).toString("latin1").split("\r\n");
    const [method, target] = line.split(" ");
    const headers: Headers = {};
    for (const field of fields) {
      const colon = field.indexOf(":");
      if (colon > 0) headers[field.slice(0, colon).toLowerCase()] = field.slice(colon + 1).trim();
    }
    handle({ method, target, headers }, buffered.subarray(end + 4));
  };
  socket.on("data", data);
}

async function listener(handle: (socket: Socket) => void, tls?: TlsFixture) {
  const sockets = new Set<Socket>();
  const server: Server = tls ? createTlsServer(tls, handle) : createServer(handle);
  server.on("connection", socket => {
    sockets.add(socket);
    socket.on("error", () => {});
    socket.once("close", () => sockets.delete(socket));
    socket.setTimeout(30_000, () => socket.destroy());
  });
  server.on("tlsClientError", () => {});
  await new Promise<void>((resolve, reject) => { server.once("error", reject); server.listen(0, "127.0.0.1", resolve); });
  const address = server.address();
  if (!address || typeof address === "string") throw new Error("Fixture must listen on loopback TCP.");
  return {
    port: address.port,
    async close() {
      const stopped = new Promise<void>((resolve, reject) => server.close(error => error ? reject(error) : resolve()));
      for (const socket of sockets) socket.destroy();
      await stopped;
    },
  };
}

async function origin(tls?: TlsFixture) {
  const requests: Request[] = [];
  const running = await listener(socket => readHeader(socket, request => {
    requests.push(request);
    const authenticate = request.target.startsWith("/auth");
    const body = authenticate ? "origin-authentication-required" : fixtureText;
    socket.end("HTTP/1.1 " + (authenticate ? "401 Unauthorized" : "200 OK") + "\r\nContent-Type: text/html\r\nCache-Control: no-store\r\nConnection: close\r\n"
      + (authenticate ? 'WWW-Authenticate: Basic realm="origin-fixture"\r\n' : "") + "Content-Length: " + Buffer.byteLength(body) + "\r\n\r\n" + body);
  }), tls);
  return { ...running, requests, url: (tls ? "https" : "http") + "://127.0.0.1:" + running.port };
}

async function httpProxy(port: number, options: { credentials?: { username: string; password: string }; tls?: TlsFixture } = {}) {
  const requests: Request[] = [];
  const upstreams = new Set<Socket>();
  const authorization = options.credentials ? "Basic " + Buffer.from(options.credentials.username + ":" + options.credentials.password).toString("base64") : undefined;
  const running = await listener(socket => readHeader(socket, (request, remainder) => {
    requests.push(request);
    if (authorization && request.headers["proxy-authorization"] !== authorization) {
      socket.end('HTTP/1.1 407 Proxy Authentication Required\r\nProxy-Authenticate: Basic realm="proxy-fixture"\r\nContent-Length: 0\r\nConnection: close\r\n\r\n');
      return;
    }
    const target = URL.parse(request.method === "CONNECT" ? "https://" + request.target : request.target);
    // Background browser traffic is refused locally. This fixture never opens
    // an Internet connection and never resolves arbitrary browser hostnames.
    if (!target || target.hostname !== "127.0.0.1" || Number(target.port) !== port) {
      socket.end("HTTP/1.1 502 Bad Gateway\r\nContent-Length: 0\r\nConnection: close\r\n\r\n");
      return;
    }
    const upstream = createConnection({ host: "127.0.0.1", port });
    upstreams.add(upstream);
    upstream.once("close", () => upstreams.delete(upstream));
    upstream.on("error", () => socket.destroy());
    socket.on("error", () => upstream.destroy());
    socket.once("close", () => upstream.destroy());
    upstream.once("connect", () => {
      if (request.method === "CONNECT") socket.write("HTTP/1.1 200 Connection Established\r\n\r\n");
      else {
        const headers = Object.entries(request.headers).filter(([name]) => !["proxy-authorization", "proxy-connection", "connection"].includes(name));
        upstream.write(request.method + " " + target.pathname + target.search + " HTTP/1.1\r\n" + headers.map(([name, value]) => name + ": " + value).join("\r\n") + "\r\nConnection: close\r\n\r\n");
      }
      if (remainder.length) upstream.write(remainder);
      upstream.pipe(socket); socket.pipe(upstream); socket.resume();
    });
  }), options.tls);
  return {
    ...running, requests, server: (options.tls ? "https" : "http") + "://127.0.0.1:" + running.port,
    async close() { for (const socket of upstreams) socket.destroy(); await running.close(); },
  };
}

async function socksProxy(port: number) {
  const targets: string[] = [];
  const upstreams = new Set<Socket>();
  const running = await listener(socket => {
    let buffer = Buffer.alloc(0);
    let greeted = false;
    const data = (chunk: Buffer) => {
      buffer = Buffer.concat([buffer, chunk]);
      if (buffer.length > 4096) { socket.destroy(); return; }
      if (!greeted) {
        if (buffer.length < 2 || buffer.length < 2 + buffer[1]) return;
        if (buffer[0] !== 5 || !buffer.subarray(2, 2 + buffer[1]).includes(0)) { socket.end(Buffer.from([5, 255])); return; }
        buffer = buffer.subarray(2 + buffer[1]); greeted = true; socket.write(Buffer.from([5, 0]));
      }
      if (buffer.length < 5) return;
      const length = buffer[3] === 1 ? 4 : buffer[3] === 3 ? buffer[4] + 1 : buffer[3] === 4 ? 16 : 0;
      if (!length || buffer[0] !== 5 || buffer[1] !== 1) { socket.destroy(); return; }
      if (buffer.length < 4 + length + 2) return;
      const host = buffer[3] === 1 ? [...buffer.subarray(4, 8)].join(".") : buffer[3] === 3 ? buffer.subarray(5, 4 + length).toString() : "unsupported-ipv6";
      const targetPort = buffer.readUInt16BE(4 + length);
      if (host !== "127.0.0.1" || targetPort !== port) { socket.end(Buffer.from([5, 2, 0, 1, 0, 0, 0, 0, 0, 0])); return; }
      targets.push(host + ":" + targetPort);
      socket.off("data", data); socket.pause();
      const remainder = buffer.subarray(6 + length);
      const upstream = createConnection({ host: "127.0.0.1", port });
      upstreams.add(upstream);
      upstream.once("close", () => upstreams.delete(upstream));
      upstream.on("error", () => socket.destroy());
      socket.once("close", () => upstream.destroy());
      upstream.once("connect", () => {
        socket.write(Buffer.from([5, 0, 0, 1, 127, 0, 0, 1, 0, 0]));
        if (remainder.length) upstream.write(remainder);
        upstream.pipe(socket); socket.pipe(upstream); socket.resume();
      });
    };
    socket.on("data", data);
  });
  return { ...running, targets, server: "socks5://127.0.0.1:" + running.port,
    async close() { for (const socket of upstreams) socket.destroy(); await running.close(); } };
}

const shellQuote = (value: string) => "'" + value.replaceAll("'", "'\\''") + "'";
function launchOptions(binary: string, dir: string, name: string, server: string, credentials?: { username: string; password: string }): ChromiumLaunch {
  let executable = binary;
  if (process.platform === "darwin") {
    executable = join(dir, "fixture-browser-" + name);
    writeFileSync(executable, "#!/bin/sh\nexec " + [binary, "--use-mock-keychain"].map(shellQuote).join(" ") + ' "$@"\n', { mode: 0o700 });
  }
  return { executable, profileDir: join(dir, "profile-" + name), headless: true, proxy: { server, ...(credentials ? { credentials } : {}) } };
}

// Bun patches the live named spawn import used by CdpPipe on every platform.
// This test-local hook matches only our exact executable/profile/pipe launch,
// restores immediately after startup, and never changes production TLS checks.
async function launchWithFixtureCertificate(launch: ChromiumLaunch, certificate: Buffer): Promise<CdpPipe> {
  const spki = new X509Certificate(certificate).publicKey.export({ format: "der", type: "spki" });
  const flag = "--ignore-certificate-errors-spki-list=" + createHash("sha256").update(spki).digest("base64");
  const spawn = childProcess.spawn;
  let injections = 0;
  const intercepted = ((command: string, args?: readonly string[] | childProcess.SpawnOptions, options?: childProcess.SpawnOptions) => {
    if (!Array.isArray(args)) return spawn(command, [], (args as childProcess.SpawnOptions | undefined) ?? {});
    const owned = command === launch.executable && args.includes("--remote-debugging-pipe") && args.includes("--user-data-dir=" + launch.profileDir);
    if (owned) injections++;
    return spawn(command, owned ? [flag, ...args] : args, options ?? {});
  }) as typeof childProcess.spawn;
  const hook = spyOn(childProcess, "spawn").mockImplementation(intercepted);
  let pipe: CdpPipe | undefined;
  try {
    pipe = await CdpPipe.launch(launch, AbortSignal.timeout(40_000));
    if (injections !== 1) throw new Error("The fixture must intercept exactly its one owned browser launch.");
    return pipe;
  } catch (error) { await pipe?.close(); throw error; }
  finally { hook.mockRestore(); }
}

async function deadline<T>(promise: Promise<T>, timeout = 15_000): Promise<T> {
  let timer: NodeJS.Timeout | undefined;
  try { return await Promise.race([promise, new Promise<never>((_, reject) => { timer = setTimeout(() => reject(new Error("Proxy fixture deadline exceeded.")), timeout); })]); }
  finally { clearTimeout(timer); }
}
async function navigate(pipe: CdpPipe, url: string) {
  const { targetId } = z.object({ targetId: z.string() }).parse(await pipe.send("Target.createTarget", { url: "about:blank" }));
  const { sessionId } = z.object({ sessionId: z.string() }).parse(await pipe.send("Target.attachToTarget", { targetId, flatten: true }));
  const response = z.object({ errorText: z.string().optional() }).parse(await pipe.send("Page.navigate", { url }, sessionId));
  return { ...response, sessionId, targetId };
}
async function body(pipe: CdpPipe, sessionId: string) {
  for (let attempt = 0; attempt < 100; attempt++) {
    const result = z.object({ result: z.object({ value: z.string().optional() }) }).parse(await pipe.send("Runtime.evaluate", { expression: "document.body?.textContent ?? ''", returnByValue: true }, sessionId));
    if (result.result.value?.includes(fixtureText)) return result.result.value;
    await Bun.sleep(25);
  }
  throw new Error("The proxied document did not commit.");
}

const git = process.platform === "win32" ? Bun.which("git") : undefined;
const windowsOpenSSL = process.platform === "win32" ? [
  ...(git ? [join(dirname(dirname(git)), "usr", "bin", "openssl.exe")] : []),
  join(process.env.PROGRAMFILES ?? "C:\\Program Files", "Git", "usr", "bin", "openssl.exe"),
  join(process.env["PROGRAMFILES(X86)"] ?? "C:\\Program Files (x86)", "Git", "usr", "bin", "openssl.exe"),
] : [];
const openssl = Bun.which("openssl") ?? windowsOpenSSL.map(path => Bun.which(path)).find(Boolean);
async function tlsFixture(dir: string): Promise<TlsFixture> {
  if (!openssl) throw new Error("OpenSSL is required for the TLS fixture.");
  const key = join(dir, "PUBLIC-TEST-ONLY-key.pem"), cert = join(dir, "PUBLIC-TEST-ONLY-cert.pem");
  const config = join(dir, "PUBLIC-TEST-ONLY-openssl.cnf");
  writeFileSync(config, "[req]\nprompt=no\ndistinguished_name=dn\nx509_extensions=extensions\n[dn]\nCN=localhost\n[extensions]\nsubjectAltName=DNS:localhost,IP:127.0.0.1\n", { mode: 0o600 });
  const result = Bun.spawn([openssl, "req", "-x509", "-newkey", "rsa:2048", "-nodes", "-days", "2", "-config", config, "-keyout", key, "-out", cert], { stdin: "ignore", stdout: "ignore", stderr: "ignore" });
  if (await result.exited !== 0) throw new Error("Could not create the disposable TLS fixture.");
  return { key: readFileSync(key), cert: readFileSync(cert) };
}

const required = process.env.GEMINATION_TEST_BROWSERS;
const kinds = required ? required.split(",").map(value => family.parse(value)) : family.options.filter(kind => kind !== "ego-lite" && findChromium({ kind }));
const override = process.env.GEMINATION_TEST_BROWSER_BIN;
if (override && (!required || kinds.length !== 1)) throw new Error("Select exactly one GEMINATION_TEST_BROWSERS product for GEMINATION_TEST_BROWSER_BIN.");
const credentials = { username: "proxy-fixture-user", password: "proxy-fixture-password" };

for (const kind of kinds) {
  const executable = findChromium({ kind, override });
  if (!executable) throw new Error("CI requires the selected browser; fixtures never install one.");
  test(kind + ": a real proxy authenticates HTTP and never gives its credentials to origin auth", async () => {
    const dir = mkdtempSync(join(tmpdir(), "gemination-proxy-http-"));
    const site = await origin(), proxy = await httpProxy(site.port, { credentials });
    let pipe: CdpPipe | undefined;
    try {
      pipe = await CdpPipe.launch(launchOptions(executable, dir, "http", proxy.server, credentials), AbortSignal.timeout(40_000));
      const page = await deadline(navigate(pipe, site.url + "/success"));
      expect(page.errorText).toBeUndefined();
      expect(await deadline(body(pipe, page.sessionId))).toContain(fixtureText);
      expect(proxy.requests.some(request => request.headers["proxy-authorization"] === "Basic " + Buffer.from(credentials.username + ":" + credentials.password).toString("base64"))).toBe(true);
      await deadline(navigate(pipe, site.url + "/auth"));
      expect(site.requests.some(request => request.target === "/auth")).toBe(true);
      expect(site.requests.every(request => !request.headers.authorization && !request.headers["proxy-authorization"])).toBe(true);
      pipe.assertHealthy();
    } finally { await pipe?.close(); await proxy.close(); await site.close(); await removeMockCliDir(dir); }
  }, 70_000);

  test(kind + ": an unreachable proxy never falls back to the reachable loopback origin", async () => {
    const dir = mkdtempSync(join(tmpdir(), "gemination-proxy-dead-"));
    const site = await origin(), dead = await listener(socket => socket.destroy());
    const server = "http://127.0.0.1:" + dead.port;
    await dead.close();
    let pipe: CdpPipe | undefined;
    try {
      pipe = await CdpPipe.launch(launchOptions(executable, dir, "dead", server), AbortSignal.timeout(40_000));
      const response = await deadline(navigate(pipe, site.url + "/must-not-connect"));
      expect(response.errorText).toMatch(/PROXY|TUNNEL|CONNECTION/i);
      expect(site.requests).toHaveLength(0);
    } finally { await pipe?.close(); await site.close(); await removeMockCliDir(dir); }
  }, 65_000);

  test(kind + ": wrong proxy credentials fail once without reaching the origin", async () => {
    const dir = mkdtempSync(join(tmpdir(), "gemination-proxy-auth-refused-"));
    const site = await origin(), proxy = await httpProxy(site.port, { credentials });
    let pipe: CdpPipe | undefined;
    try {
      pipe = await CdpPipe.launch(launchOptions(executable, dir, "wrong", proxy.server, { ...credentials, password: "wrong-fixture-password" }), AbortSignal.timeout(40_000));
      const response = await deadline(navigate(pipe, site.url + "/must-not-connect")).catch(error => ({ errorText: String(error) }));
      expect(response.errorText).toBeDefined();
      expect(site.requests).toHaveLength(0);
      expect(proxy.requests.filter(request => request.headers["proxy-authorization"])).toHaveLength(1);
    } finally { await pipe?.close(); await proxy.close(); await site.close(); await removeMockCliDir(dir); }
  }, 65_000);

  test(kind + ": two owned profiles use only their bound proxy and reject a running profile handoff", async () => {
    const dir = mkdtempSync(join(tmpdir(), "gemination-proxy-isolation-"));
    const site = await origin(), first = await httpProxy(site.port), second = await httpProxy(site.port);
    let a: CdpPipe | undefined, b: CdpPipe | undefined;
    try {
      const launchA = launchOptions(executable, dir, "a", first.server), launchB = launchOptions(executable, dir, "b", second.server);
      a = await CdpPipe.launch(launchA, AbortSignal.timeout(40_000));
      b = await CdpPipe.launch(launchB, AbortSignal.timeout(40_000));
      expect((await deadline(navigate(a, site.url + "/account-a"))).errorText).toBeUndefined();
      expect((await deadline(navigate(b, site.url + "/account-b"))).errorText).toBeUndefined();
      expect(first.requests.some(request => request.target.endsWith("/account-a"))).toBe(true);
      expect(first.requests.some(request => request.target.endsWith("/account-b"))).toBe(false);
      expect(second.requests.some(request => request.target.endsWith("/account-b"))).toBe(true);
      expect(second.requests.some(request => request.target.endsWith("/account-a"))).toBe(false);
      await expect(CdpPipe.launch({ ...launchA, proxy: { server: second.server } }, AbortSignal.timeout(5_000))).rejects.toThrow();
      expect((await deadline(navigate(a, site.url + "/still-account-a"))).errorText).toBeUndefined();
      expect(first.requests.some(request => request.target.endsWith("/still-account-a"))).toBe(true);
      expect(second.requests.some(request => request.target.endsWith("/still-account-a"))).toBe(false);
    } finally { await a?.close(); await b?.close(); await first.close(); await second.close(); await site.close(); await removeMockCliDir(dir); }
  }, 120_000);

  test(kind + ": SOCKS5 without credentials carries the request through its TCP handshake", async () => {
    const dir = mkdtempSync(join(tmpdir(), "gemination-proxy-socks-"));
    const site = await origin(), proxy = await socksProxy(site.port);
    let pipe: CdpPipe | undefined;
    try {
      pipe = await CdpPipe.launch(launchOptions(executable, dir, "socks", proxy.server), AbortSignal.timeout(40_000));
      const response = await deadline(navigate(pipe, site.url + "/socks"));
      expect(response.errorText).toBeUndefined();
      expect(await deadline(body(pipe, response.sessionId))).toContain(fixtureText);
      expect(proxy.targets).toContain("127.0.0.1:" + site.port);
    } finally { await pipe?.close(); await proxy.close(); await site.close(); await removeMockCliDir(dir); }
  }, 65_000);

  test.skipIf(!openssl)(kind + ": authenticated CONNECT and HTTPS proxy use only the fixture TLS key", async () => {
    const dir = mkdtempSync(join(tmpdir(), "gemination-proxy-tls-"));
    const tls = await tlsFixture(dir), site = await origin(tls);
    const plain = await httpProxy(site.port, { credentials }), secure = await httpProxy(site.port, { credentials, tls });
    let pipe: CdpPipe | undefined;
    try {
      for (const [name, proxy] of [["connect", plain], ["https", secure]] as const) {
        pipe = await launchWithFixtureCertificate(launchOptions(executable, dir, name, proxy.server, credentials), tls.cert);
        const response = await deadline(navigate(pipe, site.url + "/" + name));
        expect(response.errorText).toBeUndefined();
        expect(await deadline(body(pipe, response.sessionId))).toContain(fixtureText);
        expect(proxy.requests.some(request => request.method === "CONNECT" && request.headers["proxy-authorization"])).toBe(true);
        expect(site.requests.every(request => !request.headers.authorization && !request.headers["proxy-authorization"])).toBe(true);
        await pipe.close(); pipe = undefined;
      }
    } finally { await pipe?.close(); await plain.close(); await secure.close(); await site.close(); await removeMockCliDir(dir); }
  }, 120_000);

  test.skipIf(!openssl)(kind + ": an untrusted HTTPS proxy cannot receive credentials or reach the origin", async () => {
    const dir = mkdtempSync(join(tmpdir(), "gemination-proxy-untrusted-"));
    const tls = await tlsFixture(dir), site = await origin(), proxy = await httpProxy(site.port, { credentials, tls });
    let pipe: CdpPipe | undefined;
    try {
      pipe = await CdpPipe.launch(launchOptions(executable, dir, "untrusted", proxy.server, credentials), AbortSignal.timeout(40_000));
      const response = await deadline(navigate(pipe, site.url + "/must-not-connect"));
      expect(response.errorText).toMatch(/CERT|PROXY|TUNNEL|CONNECTION/i);
      expect(proxy.requests).toHaveLength(0);
      expect(site.requests).toHaveLength(0);
    } finally { await pipe?.close(); await proxy.close(); await site.close(); await removeMockCliDir(dir); }
  }, 65_000);
}
