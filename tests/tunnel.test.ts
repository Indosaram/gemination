import { afterEach, beforeAll, describe, expect, test } from "bun:test";
import { existsSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { createServer, type Socket } from "node:net";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { PassThrough } from "node:stream";
import { defaultConfig } from "../src/config.ts";
import { AuditLogger } from "../src/security.ts";
import { OAuthServer } from "../src/oauth.ts";
import { ProcessManager } from "../src/process-manager.ts";
import { startGeminationHttpServer } from "../src/http-server.ts";
import { TunnelController } from "../src/tunnel-controller.ts";
import {
  extractTailscaleEnableUrl,
  extractTailscaleFunnelUrl,
  findTailscaleBinary,
  hasTailscaleFunnelRoute,
  inspectTailscaleFunnelRouteAsync,
  inspectTailscaleStatus,
  parseTailscaleStatusJson,
  probeHttpsViaIp,
  startCloudflaredQuickTunnel,
  startTailscaleFunnel,
  type TailscaleStatusInfo,
} from "../src/tunnel.ts";
import {
  formatTunnelMenu,
  getDefaultMenuChoice,
  normalizeCustomPublicUrl,
  promptTunnelSelection,
} from "../src/tunnel-selector.ts";
import { makeMockCli, prepareMockCli, removeMockCliDir } from "./helpers/mock-cli.ts";

beforeAll(prepareMockCli, 120_000);

const tempDirs: string[] = [];

function makeTempScript(filename: string, jsBody: string): string {
  const dir = mkdtempSync(join(tmpdir(), "gemination-tunnel-test-"));
  tempDirs.push(dir);
  return makeMockCli(dir, filename, jsBody);
}

afterEach(async () => {
  while (tempDirs.length > 0) {
    await removeMockCliDir(tempDirs.pop()!);
  }
});

describe("Tailscale status & URL helpers", () => {
  test("parses Running status JSON, strips trailing dot, detects HTTPS & Funnel caps", () => {
    const raw = JSON.stringify({
      BackendState: "Running",
      Self: {
        DNSName: "my-mac.tail1234.ts.net.",
        CapMap: {
          https: [],
          "https://tailscale.com/cap/funnel": [],
        },
      },
    });

    const defaultPort = parseTailscaleStatusJson(raw, 443);
    expect(defaultPort.running).toBe(true);
    expect(defaultPort.dnsName).toBe("my-mac.tail1234.ts.net");
    expect(defaultPort.publicUrl).toBe("https://my-mac.tail1234.ts.net");
    expect(defaultPort.httpsEnabled).toBe(true);
    expect(defaultPort.funnelCapabilityDetected).toBe(true);

    const altPort = parseTailscaleStatusJson(raw, 8443);
    expect(altPort.publicUrl).toBe("https://my-mac.tail1234.ts.net:8443");
  });

  test("handles Stopped backend state and missing DNSName cleanly", () => {
    const stopped = parseTailscaleStatusJson(JSON.stringify({ BackendState: "Stopped" }));
    expect(stopped.running).toBe(false);
    expect(stopped.dnsName).toBeUndefined();
    expect(stopped.publicUrl).toBeUndefined();

    const noDns = parseTailscaleStatusJson(JSON.stringify({ BackendState: "Running", Self: {} }));
    expect(noDns.running).toBe(true);
    expect(noDns.dnsName).toBeUndefined();
  });

  test("extracts only ts.net funnel URLs and Tailscale admin enable links", () => {
    expect(extractTailscaleFunnelUrl("  https://mac.tail95.ts.net/  ")).toBe("https://mac.tail95.ts.net");
    expect(extractTailscaleFunnelUrl("Available: https://mac.tail95.ts.net:8443/")).toBe("https://mac.tail95.ts.net:8443");
    expect(extractTailscaleFunnelUrl("https://tailscale.com/kb/1247/funnel")).toBeNull();
    expect(extractTailscaleFunnelUrl("https://login.tailscale.com/f/funnel?node=abc")).toBeNull();

    expect(extractTailscaleEnableUrl("To enable, visit: https://login.tailscale.com/f/funnel?node=123.")).toBe(
      "https://login.tailscale.com/f/funnel?node=123",
    );
    expect(extractTailscaleEnableUrl("https://example.com/nope")).toBeNull();
  });

  test("findTailscaleBinary honors TAILSCALE_BIN override", () => {
    const fakeBin = makeTempScript("fake-tailscale", "process.exit(0);\n");
    expect(findTailscaleBinary({ TAILSCALE_BIN: fakeBin })).toBe(fakeBin);
  });

  test("findTailscaleBinary prefers PATH CLI over macOS app bundle on darwin", () => {
    const pathBin = makeTempScript("tailscale", "process.exit(0);\n");
    const appBin = makeTempScript("app-tailscale", "process.exit(0);\n");
    expect(findTailscaleBinary({ PATH: dirname(pathBin) }, "darwin", appBin)).toBe(pathBin);
    expect(findTailscaleBinary({ PATH: "" }, "darwin", appBin)).toBe(appBin);
    expect(findTailscaleBinary({ TAILSCALE_BIN: appBin, PATH: dirname(pathBin) }, "darwin", appBin)).toBe(appBin);
  });

  test("hasTailscaleFunnelRoute checks both top-level and Foreground entries", () => {
    const foregroundJson = JSON.stringify({
      Web: { "node.ts.net:4173": { Handlers: { "/": { Proxy: "http://127.0.0.1:4173" } } } },
      Foreground: {
        abc: {
          Web: { "node.ts.net:443": { Handlers: { "/": { Proxy: "http://127.0.0.1:3847" } } } },
          AllowFunnel: { "node.ts.net:443": true },
        },
      },
    });
    expect(hasTailscaleFunnelRoute(foregroundJson, 443, 3847)).toBe(true);
    expect(hasTailscaleFunnelRoute(foregroundJson, 443, 9999)).toBe(false);
    expect(hasTailscaleFunnelRoute(foregroundJson, 8443, 3847)).toBe(false);

    const serveOnlyJson = JSON.stringify({
      Web: { "node.ts.net:443": { Handlers: { "/": { Proxy: "http://127.0.0.1:3847" } } } },
      AllowFunnel: { "node.ts.net:443": false },
    });
    expect(hasTailscaleFunnelRoute(serveOnlyJson, 443, 3847)).toBe(false);
  });

  test("inspectTailscaleFunnelRouteAsync reports an unreadable status as unknown, not as a missing route", async () => {
    const dir = mkdtempSync(join(tmpdir(), "gemination-route-status-"));
    tempDirs.push(dir);
    const modeFile = join(dir, "mode");
    const binary = makeTempScript("tailscale-serve-status",
      `const modeFile = ${JSON.stringify(modeFile)};\n` + String.raw`
import { readFileSync } from 'node:fs';
if (process.argv.slice(2).join(' ') !== 'serve status --json') process.exit(4);
const mode = readFileSync(modeFile, 'utf8');
if (mode === 'fail') process.exit(1);
if (mode === 'garbage') console.log('Tailscale.CLIError error 3');
if (mode === 'empty') console.log('{}');
if (mode === 'route') console.log(JSON.stringify({Foreground:{s:{Web:{'node.ts.net:443':{Handlers:{'/':{Proxy:'http://127.0.0.1:3847'}}}},AllowFunnel:{'node.ts.net:443':true}}}}));
`);
    const inspect = (mode: string) => {
      writeFileSync(modeFile, mode, "utf8");
      return inspectTailscaleFunnelRouteAsync(443, 3847, binary);
    };
    expect(await inspect("fail")).toMatchObject({ checked: false, active: false });
    expect(await inspect("garbage")).toMatchObject({ checked: false, active: false });
    expect(await inspect("empty")).toMatchObject({ checked: true, active: false });
    expect(await inspect("route")).toMatchObject({ checked: true, active: true });
  });

  test("startTailscaleFunnel waits through transient NoState until Running", async () => {
    const stateDir = mkdtempSync(join(tmpdir(), "gemination-ts-wait-"));
    tempDirs.push(stateDir);
    const countFile = join(stateDir, "count");
    const fakeTailscale = makeTempScript(
      "tailscale-wait-ready",
      `import { existsSync, readFileSync, writeFileSync } from "node:fs";
const cmd = process.argv[2];
if (cmd === "status") {
  const n = existsSync(${JSON.stringify(countFile)}) ? Number(readFileSync(${JSON.stringify(countFile)}, "utf8")) : 0;
  writeFileSync(${JSON.stringify(countFile)}, String(n + 1), "utf8");
  if (n < 2) {
    console.log('{"BackendState":"NoState"}');
  } else {
    console.log('{"BackendState":"Running","Self":{"DNSName":"ready-mac.tail999.ts.net.","CapMap":{"https":[]}}}');
  }
  process.exit(0);
}
if (cmd === "funnel") {
  console.log("https://ready-mac.tail999.ts.net/");
  process.on("SIGINT", () => process.exit(0));
  process.on("SIGTERM", () => process.exit(0));
  setInterval(() => {}, 1000);
}
`,
    );

    const notices: string[] = [];
    const handle = await startTailscaleFunnel("http://127.0.0.1:3847", {
      binary: fakeTailscale,
      waitForReadyMs: 5_000,
      readyPollIntervalMs: 50,
      timeoutMs: 5_000,
      onNotice: (msg) => notices.push(msg),
    });
    expect(handle.publicUrl).toBe("https://ready-mac.tail999.ts.net");
    expect(notices.some((n) => n.includes("준비 대기"))).toBe(true);
    await handle.stop();
  });

  test("TS_SOCKET is one global argument for sync and async status and funnel", async () => {
    const binary = makeTempScript("tailscale-socket", `
const [socket, command, ...args] = process.argv.slice(2);
if (socket !== "--socket=/tmp/test socket.sock") process.exit(2);
if (command === "status" && args.join() === "--json") {
  console.log('{"BackendState":"Running","Self":{"DNSName":"mock.tail999.ts.net."}}');
} else if (command === "funnel" && args.join() === "--https=443,http://127.0.0.1:3847") {
  console.log("https://mock.tail999.ts.net/");
  setInterval(() => {}, 1000);
} else process.exit(3);
`);
    const prior = process.env.TS_SOCKET;
    try {
      process.env.TS_SOCKET = "/tmp/test socket.sock";
      expect(inspectTailscaleStatus(443, binary).running).toBe(true);
      const handle = await startTailscaleFunnel("http://127.0.0.1:3847", { binary, timeoutMs: 5_000 });
      try { expect(handle.publicUrl).toBe("https://mock.tail999.ts.net"); }
      finally { await handle.stop(); }
    } finally {
      if (prior === undefined) delete process.env.TS_SOCKET;
      else process.env.TS_SOCKET = prior;
    }
  }, 15_000);

  test("startTailscaleFunnel resolves funnel URL and cleans up cleanly", async () => {
    const fakeTailscale = makeTempScript(
      "tailscale-ok",
      `const cmd = process.argv[2];
if (cmd === "status") {
  console.log('{"BackendState":"Running","Self":{"DNSName":"mock-mac.tail999.ts.net.","CapMap":{"https":[]}}}');
  process.exit(0);
}
if (cmd === "funnel") {
  console.log("Available on the internet:");
  console.log("https://mock-mac.tail999.ts.net/");
  console.log("|-- proxy " + (process.argv[4] ?? ""));
  process.on("SIGINT", () => process.exit(0));
  process.on("SIGTERM", () => process.exit(0));
  setInterval(() => {}, 1000);
} else {
  process.exit(1);
}
`,
    );

    const status = inspectTailscaleStatus(443, fakeTailscale);
    expect(status.running).toBe(true);
    expect(status.publicUrl).toBe("https://mock-mac.tail999.ts.net");

    const handle = await startTailscaleFunnel("http://127.0.0.1:3847", {
      binary: fakeTailscale,
      timeoutMs: 5_000,
    });
    expect(handle.provider).toBe("tailscale");
    expect(handle.publicUrl).toBe("https://mock-mac.tail999.ts.net");
    await handle.stop();
  });

  test("startTailscaleFunnel surfaces admin enable URL notice before funnel URL arrives", async () => {
    const fakeTailscale = makeTempScript(
      "tailscale-activate",
      `const cmd = process.argv[2];
if (cmd === "status") {
  console.log('{"BackendState":"Running","Self":{"DNSName":"activate-mac.tail999.ts.net.","CapMap":{"https":[]}}}');
  process.exit(0);
}
if (cmd === "funnel") {
  console.log("Funnel is not enabled on your tailnet.");
  console.log("To enable, visit https://login.tailscale.com/f/funnel?node=n123");
  await new Promise((r) => setTimeout(r, 100));
  console.log("https://activate-mac.tail999.ts.net/");
  process.on("SIGINT", () => process.exit(0));
  process.on("SIGTERM", () => process.exit(0));
  setInterval(() => {}, 1000);
} else {
  process.exit(1);
}
`,
    );

    const notices: string[] = [];
    const handle = await startTailscaleFunnel("http://127.0.0.1:3847", {
      binary: fakeTailscale,
      timeoutMs: 5_000,
      onNotice: (msg) => notices.push(msg),
    });
    expect(notices.length).toBe(1);
    expect(notices[0]).toContain("https://login.tailscale.com/f/funnel?node=n123");
    expect(handle.publicUrl).toBe("https://activate-mac.tail999.ts.net");
    await handle.stop();
  });

  // Exercise foreground EOF through the real controller and HTTP server. The
  // fixture process records the port, target and socket for every invocation.
  test.each(["offline", "switch", "stop", "pending"] as const)(
    "foreground Funnel lifetime after daemon loss (%s)", async scenario => {
      const configDir = mkdtempSync(join(tmpdir(), "gemination-reconnect-"));
      tempDirs.push(configDir);
      const file = join(configDir, "calls");
      const binary = makeTempScript("funnel-reconnect",
        `const file = ${JSON.stringify(file)}, scenario = ${JSON.stringify(scenario)};\n` + String.raw`
import { appendFileSync, existsSync, readFileSync } from 'node:fs';
const [socket, command, ...args] = process.argv.slice(2);
if (socket !== '--socket=/tmp/isolated funnel.sock') process.exit(3);
const previous = existsSync(file) ? readFileSync(file, 'utf8').trim().split('\n') : [];
appendFileSync(file, [command, ...args].join(' ') + '\n');
if (command === 'status') {
  const retry = previous.filter(s => s === 'status --json').length;
  const other = retry === 1 && scenario === 'switch';
  const down = retry === 1 && scenario === 'offline';
  console.log(JSON.stringify({BackendState:down?'Stopped':'Running',Self:{DNSName:other?'different.tail999.ts.net.':'test.tail999.ts.net.'}}));
} else if (command === 'funnel') {
  const first = !previous.some(s => s.startsWith('funnel '));
  if (first || scenario !== 'pending') console.log('https://test.tail999.ts.net:8443/');
  if (first) setTimeout(() => process.exit(scenario === 'switch' ? 1 : 0), 100);
  else setInterval(() => {}, 1000);
} else process.exit(4);
`);
      const prevBinary = process.env.TAILSCALE_BIN;
      const prevSocket = process.env.TS_SOCKET;
      const config = defaultConfig();
      config.port = 0;
      config.roots = [configDir];
      const server = startGeminationHttpServer({
        config, configDir, oauth: new OAuthServer(configDir, config),
        processManager: new ProcessManager(), audit: new AuditLogger(configDir),
      });
      const offline = Promise.withResolvers<void>();
      const restored = Promise.withResolvers<void>();
      const states: string[] = [];
      const controller = new TunnelController({
        config, configDir, serverHandle: server,
        onStateChange(snap) {
          states.push(snap.state);
          if (states.length === 3 && snap.state === "starting") offline.resolve();
          if (states.length === 4 && snap.state === "connected") restored.resolve();
        },
      });
      const log = () => readFileSync(file, "utf8").trim().split("\n");
      const status = "status --json";
      const launch = "funnel --https=8443 " + server.localBaseUrl;
      const url = "https://test.tail999.ts.net:8443";
      try {
        process.env.TS_SOCKET = "/tmp/isolated funnel.sock";
        process.env.TAILSCALE_BIN = binary;
        const snap = await controller.start({ mode: "tailscale", httpsPort: 8443, skipProbe: true, persist: false });
        expect(snap.publicUrl).toBe(url);
        await offline.promise;
        expect(server.getPublicBaseUrl()).toBe(server.localBaseUrl);
        expect(controller.getSnapshot().publicUrl).toBeUndefined();
        if (scenario === "stop") {
          await controller.stop();
          await Bun.sleep(1200);
          expect(log()).toEqual([status, launch]);
          expect(controller.getSnapshot().state).toBe("idle");
        } else if (scenario === "pending") {
          const deadline = Date.now() + 6_000;
          while (log().length < 4 && Date.now() < deadline) await Bun.sleep(40);
          expect(log()).toEqual([status, launch, status, launch]);
          await controller.start({ mode: "none", persist: false });
          expect(server.getPublicBaseUrl()).toBe(server.localBaseUrl);
          expect(controller.getSnapshot()).toMatchObject({ mode: "none", state: "connected" });
        } else {
          await restored.promise;
          expect(server.getPublicBaseUrl()).toBe(url);
          expect(states).toEqual(["starting", "connected", "starting", "connected"]);
          expect(log()).toEqual([status, launch, status, status, launch]);
        }
      } finally {
        await controller.stop();
        await server.stop();
        if (prevBinary === undefined) delete process.env.TAILSCALE_BIN;
        else process.env.TAILSCALE_BIN = prevBinary;
        if (prevSocket === undefined) delete process.env.TS_SOCKET;
        else process.env.TS_SOCKET = prevSocket;
      }
    }, 15_000);

  test("startTailscaleFunnel fails clearly when Tailscale is stopped", async () => {
    const fakeTailscale = makeTempScript(
      "tailscale-stopped",
      `if (process.argv[2] === "status") {
  console.log('{"BackendState":"Stopped"}');
  process.exit(0);
}
process.exit(1);
`,
    );

    await expect(
      startTailscaleFunnel("http://127.0.0.1:3847", { binary: fakeTailscale }),
    ).rejects.toThrow("실행/로그인되어 있지 않습니다");
  });

  test("startTailscaleFunnel aborts in-flight startup promptly when AbortSignal fires", async () => {
    const fakeTailscale = makeTempScript(
      "tailscale-hang",
      `const cmd = process.argv[2];
if (cmd === "status") {
  console.log('{"BackendState":"Running","Self":{"DNSName":"hang-mac.tail999.ts.net.","CapMap":{"https":[]}}}');
  process.exit(0);
}
if (cmd === "funnel") {
  process.on("SIGINT", () => process.exit(0));
  process.on("SIGTERM", () => process.exit(0));
  setInterval(() => {}, 1000);
} else {
  process.exit(1);
}
`,
    );

    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 80);
    const started = Date.now();
    try {
      await expect(
        startTailscaleFunnel("http://127.0.0.1:3847", {
          binary: fakeTailscale,
          timeoutMs: 30_000,
          signal: controller.signal,
        }),
      ).rejects.toThrow("aborted");
      expect(Date.now() - started).toBeLessThan(3_000);
    } finally {
      clearTimeout(timer);
    }
  });
});

describe("Tunnel selector & custom URL normalization", () => {
  const readyTailscale: TailscaleStatusInfo = {
    binary: "/usr/local/bin/tailscale",
    installed: true,
    running: true,
    dnsName: "node.tailnet.ts.net",
    publicUrl: "https://node.tailnet.ts.net",
    httpsEnabled: true,
    funnelCapabilityDetected: true,
    detail: "준비됨 · https://node.tailnet.ts.net",
  };

  const missingTailscale: TailscaleStatusInfo = {
    binary: null,
    installed: false,
    running: false,
    httpsEnabled: false,
    funnelCapabilityDetected: false,
    detail: "미설치",
  };

  test("normalizeCustomPublicUrl validates HTTPS and strips trailing /mcp", () => {
    expect(normalizeCustomPublicUrl("https://mcp.example.com/")).toEqual({
      ok: true,
      url: "https://mcp.example.com",
      strippedMcpSuffix: false,
    });
    expect(normalizeCustomPublicUrl("https://mcp.example.com/mcp")).toEqual({
      ok: true,
      url: "https://mcp.example.com",
      strippedMcpSuffix: true,
    });
    expect(normalizeCustomPublicUrl("http://insecure.example.com").ok).toBe(false);
    expect(normalizeCustomPublicUrl("not-a-url").ok).toBe(false);
  });

  test("menu renders Quick Tunnel restart warning and Tailscale fixed-URL guidance", () => {
    const cfg = defaultConfig();
    const defaultChoice = getDefaultMenuChoice(cfg, {
      tailscale: readyTailscale,
      cloudflaredBinary: "/usr/local/bin/cloudflared",
    });
    expect(defaultChoice).toBe("1");

    const text = formatTunnelMenu({
      config: cfg,
      tailscale: readyTailscale,
      cloudflaredBinary: "/usr/local/bin/cloudflared",
      defaultChoice,
    });
    expect(text).toContain("Tailscale Funnel");
    expect(text).toContain("Cloudflare Quick Tunnel");
    expect(text).toContain("서버를 껐다 켜면 URL이 매번 바뀌므로");
    expect(text).toContain("다시 등록해야 합니다");
  });

  test("promptTunnelSelection supports choices 1, 2, 3 (+/mcp strip), 4, retry on missing tool, and cancel", async () => {
    const runPrompt = async (
      lines: string[],
      ts = readyTailscale,
      cf: string | null = "/opt/homebrew/bin/cloudflared",
    ) => {
      const input = new PassThrough();
      const output = new PassThrough();
      let rendered = "";
      output.on("data", (chunk) => {
        rendered += Buffer.from(chunk).toString("utf8");
      });
      input.end(`${lines.join("\n")}\n`);
      const result = await promptTunnelSelection({
        config: defaultConfig(),
        tailscale: ts,
        cloudflaredBinary: cf,
        input,
        output,
      });
      return { result, rendered };
    };

    const pick1 = await runPrompt(["1"]);
    expect(pick1.result).toEqual({ cancelled: false, mode: "tailscale", httpsPort: 443 });

    const pick2 = await runPrompt(["2"]);
    expect(pick2.result).toEqual({ cancelled: false, mode: "quick" });

    const pick3 = await runPrompt(["3", "https://my.domain.com/mcp"]);
    expect(pick3.result).toEqual({ cancelled: false, mode: "custom", publicUrl: "https://my.domain.com" });
    expect(pick3.rendered).toContain("자동으로 제거");

    const retryMissing = await runPrompt(["1", "4"], missingTailscale, null);
    expect(retryMissing.rendered).toContain("Tailscale이 설치되어 있지 않습니다");
    expect(retryMissing.result).toEqual({ cancelled: false, mode: "none" });

    const cancel = await runPrompt(["q"]);
    expect(cancel.result).toEqual({ cancelled: true });
  });
});

describe("Cloudflare Quick Tunnel", () => {
  test("passes an isolated empty --config file and cleans it up on stop", async () => {
    const reportDir = mkdtempSync(join(tmpdir(), "gemination-quick-report-"));
    tempDirs.push(reportDir);
    const reportPath = join(reportDir, "report.json");

    const fakeCloudflared = makeTempScript(
      "cloudflared-ok",
      `import { readFileSync, writeFileSync } from "node:fs";
const args = process.argv.slice(2);
const cfgIdx = args.indexOf("--config");
const cfgPath = cfgIdx >= 0 ? args[cfgIdx + 1] : null;
const configContent = cfgPath ? readFileSync(cfgPath, "utf8") : null;
writeFileSync(${JSON.stringify(reportPath)}, JSON.stringify({ args, cfgPath, configContent }), "utf8");
console.log("INF | +--------------------------------------------------------------------------------------------+");
console.log("INF |  https://mock-quick-tunnel.trycloudflare.com                                               |");
process.on("SIGINT", () => process.exit(0));
process.on("SIGTERM", () => process.exit(0));
setInterval(() => {}, 1000);
`,
    );

    const handle = await startCloudflaredQuickTunnel("http://127.0.0.1:3847", {
      binary: fakeCloudflared,
      timeoutMs: 5_000,
    });
    expect(handle.provider).toBe("quick");
    expect(handle.publicUrl).toBe("https://mock-quick-tunnel.trycloudflare.com");

    const report = JSON.parse(readFileSync(reportPath, "utf8")) as {
      args: string[];
      cfgPath: string | null;
      configContent: string | null;
    };
    expect(report.cfgPath).toBeTruthy();
    expect(report.args).toEqual([
      "tunnel",
      "--config",
      report.cfgPath!,
      "--url",
      "http://127.0.0.1:3847",
      "--no-autoupdate",
    ]);
    expect(report.configContent?.trim()).toBe("{}");
    expect(existsSync(report.cfgPath!)).toBe(true);

    await handle.stop();
    expect(existsSync(report.cfgPath!)).toBe(false);
    expect(existsSync(dirname(report.cfgPath!))).toBe(false);
  });

  test("cleans up temporary --config directory if cloudflared exits unexpectedly", async () => {
    const reportDir = mkdtempSync(join(tmpdir(), "gemination-quick-fail-"));
    tempDirs.push(reportDir);
    const reportPath = join(reportDir, "report.json");

    const fakeCloudflared = makeTempScript(
      "cloudflared-fail",
      `import { writeFileSync } from "node:fs";
const args = process.argv.slice(2);
const cfgIdx = args.indexOf("--config");
const cfgPath = cfgIdx >= 0 ? args[cfgIdx + 1] : null;
writeFileSync(${JSON.stringify(reportPath)}, JSON.stringify({ cfgPath }), "utf8");
console.error("simulated startup failure");
process.exit(1);
`,
    );

    await expect(
      startCloudflaredQuickTunnel("http://127.0.0.1:3847", {
        binary: fakeCloudflared,
        timeoutMs: 5_000,
      }),
    ).rejects.toThrow("cloudflared exited unexpectedly with code 1");

    const report = JSON.parse(readFileSync(reportPath, "utf8")) as { cfgPath: string | null };
    expect(report.cfgPath).toBeTruthy();
    expect(existsSync(report.cfgPath!)).toBe(false);
    expect(existsSync(dirname(report.cfgPath!))).toBe(false);
  });
});

describe("TunnelController watchdog", () => {
  function makeStubServerHandle() {
    let publicBaseUrl = "http://127.0.0.1:3847";
    return {
      localBaseUrl: "http://127.0.0.1:3847",
      studioBaseUrl: "http://127.0.0.1:3848",
      port: 3847,
      setPublicBaseUrl(url: string) {
        publicBaseUrl = url;
      },
      getPublicBaseUrl() {
        return publicBaseUrl;
      },
      setRuntimeMeta() {},
      rotatePin() {
        return "000000";
      },
    };
  }

  test("restarts when Funnel route vanishes and ignores degraded-but-alive probes", async () => {
    let restartCount = 0;
    let probeCount = 0;
    let routeActive = true;
    let threeProbesResolve: (() => void) | null = null;
    const threeProbes = new Promise<void>((resolve) => {
      threeProbesResolve = resolve;
    });
    let reconnectedResolve: (() => void) | null = null;
    const reconnected = new Promise<void>((resolve) => {
      reconnectedResolve = resolve;
    });

    const cfgDir = mkdtempSync(join(tmpdir(), "gemination-wd-route-"));
    tempDirs.push(cfgDir);
    const controller = new TunnelController({
      config: defaultConfig(),
      configDir: cfgDir,
      serverHandle: makeStubServerHandle() as never,
      watchdog: {
        enabled: true,
        probeIntervalMs: 50,
        consecutiveFailureLimit: 2,
        restartCooldownMs: 0,
      },
      deps: {
        startTailscaleFunnel: async () => ({
          provider: "tailscale",
          publicUrl: "https://wd.tailnet.ts.net",
          stop: async () => {},
          restart: async () => {
            restartCount += 1;
            routeActive = true;
            reconnectedResolve?.();
          },
        }),
        probePublicEndpoint: async () => {
          probeCount += 1;
          if (probeCount >= 3) threeProbesResolve?.();
          return { ok: true, status: 200, latencyMs: 100, degraded: true, detail: "partial" };
        },
        inspectTailscaleFunnelRoute: async () => ({
          checked: true,
          active: routeActive,
          detail: routeActive ? "ok" : "missing",
        }),
      },
    });

    await controller.start({ mode: "tailscale", skipProbe: true, persist: false });
    await Promise.race([
      threeProbes,
      new Promise((_, reject) => setTimeout(() => reject(new Error("probe timeout")), 2_000)),
    ]);
    expect(restartCount).toBe(0);

    routeActive = false;
    await Promise.race([
      reconnected,
      new Promise((_, reject) => setTimeout(() => reject(new Error("route reconnect timeout")), 2_000)),
    ]);
    expect(restartCount).toBe(1);
    await controller.stop();
  });

  test("restarts after consecutive probe failures only when local /healthz is healthy", async () => {
    let restartCount = 0;
    let localHealthy = false;
    let probeHealthy = false;
    let probeCount = 0;
    let sawSkipResolve: (() => void) | null = null;
    const sawSkip = new Promise<void>((resolve) => {
      sawSkipResolve = resolve;
    });
    let reconnectedResolve: (() => void) | null = null;
    const reconnected = new Promise<void>((resolve) => {
      reconnectedResolve = resolve;
    });

    const cfgDir = mkdtempSync(join(tmpdir(), "gemination-wd-probe-"));
    tempDirs.push(cfgDir);
    const controller = new TunnelController({
      config: defaultConfig(),
      configDir: cfgDir,
      serverHandle: makeStubServerHandle() as never,
      watchdog: {
        enabled: true,
        probeIntervalMs: 50,
        consecutiveFailureLimit: 2,
        restartCooldownMs: 0,
      },
      deps: {
        startTailscaleFunnel: async () => ({
          provider: "tailscale",
          publicUrl: "https://wd2.tailnet.ts.net",
          stop: async () => {},
          restart: async () => {
            restartCount += 1;
            probeHealthy = true;
            reconnectedResolve?.();
          },
        }),
        probePublicEndpoint: async () => {
          probeCount += 1;
          return probeHealthy
            ? { ok: true, status: 200, latencyMs: 1, detail: "ok" }
            : { ok: false, latencyMs: 0, detail: "timeout" };
        },
        inspectTailscaleFunnelRoute: async () => ({ checked: true, active: true, detail: "ok" }),
        checkLocalHealthy: async () => {
          if (!localHealthy) {
            sawSkipResolve?.();
            return false;
          }
          return true;
        },
      },
    });

    await controller.start({ mode: "tailscale", skipProbe: true, persist: false });
    await Promise.race([
      sawSkip,
      new Promise((_, reject) => setTimeout(() => reject(new Error("skip timeout")), 2_000)),
    ]);
    expect(restartCount).toBe(0);
    expect(probeCount).toBeGreaterThanOrEqual(2);

    localHealthy = true;
    await Promise.race([
      reconnected,
      new Promise((_, reject) => setTimeout(() => reject(new Error("probe reconnect timeout")), 2_000)),
    ]);
    expect(restartCount).toBe(1);
    await controller.stop();
  });

  // The watchdog ends a session whose public probes keep failing. The first
  // reopen then fails because Tailscale is stopped. The tunnel must still come
  // back, and the watchdog must keep probing afterwards. This runs the real
  // reconnect loop against a fixture process, so it waits on that loop's own
  // backoff by awaiting the state change, not a fixed delay.
  test("recovers after a watchdog restart whose first reopen fails", async () => {
    const dir = mkdtempSync(join(tmpdir(), "gemination-wd-recover-"));
    tempDirs.push(dir);
    const file = join(dir, "calls");
    const binary = makeTempScript("funnel-wd-recover",
      `const file = ${JSON.stringify(file)};\n` + String.raw`
import { appendFileSync, existsSync, readFileSync } from 'node:fs';
const [command, ...args] = process.argv.slice(2);
const previous = existsSync(file) ? readFileSync(file, 'utf8').trim().split('\n') : [];
appendFileSync(file, [command, ...args].join(' ') + '\n');
if (command === 'status') {
  const stopped = previous.filter(s => s === 'status --json').length === 1;
  console.log(JSON.stringify({BackendState:stopped?'Stopped':'Running',Self:{DNSName:'test.tail999.ts.net.'}}));
} else if (command === 'funnel') {
  console.log('https://test.tail999.ts.net:8443/');
  process.on('SIGINT', () => process.exit(0));
  process.on('SIGTERM', () => process.exit(0));
  setInterval(() => {}, 1000);
} else process.exit(4);
`);
    const serverHandle = makeStubServerHandle();
    const states: string[] = [];
    let probeHealthy = false;
    const restored = Promise.withResolvers<void>();
    const probedAfterRestore = Promise.withResolvers<void>();
    const controller = new TunnelController({
      config: defaultConfig(),
      configDir: dir,
      serverHandle: serverHandle as never,
      watchdog: {
        enabled: true,
        probeIntervalMs: 50,
        consecutiveFailureLimit: 2,
        restartCooldownMs: 60_000,
      },
      onStateChange(snap) {
        if (states.at(-1) !== snap.state) states.push(snap.state);
        if (snap.state === "error") restored.reject(new Error(`tunnel ended in error: ${snap.error}`));
        if (states.length === 4 && snap.state === "connected") {
          probeHealthy = true;
          restored.resolve();
        }
      },
      deps: {
        startTailscaleFunnel: (localUrl, options) => startTailscaleFunnel(localUrl, { ...options, binary }),
        probePublicEndpoint: async () => {
          if (!probeHealthy) return { ok: false, latencyMs: 0, detail: "timeout" };
          probedAfterRestore.resolve();
          return { ok: true, status: 200, latencyMs: 1, detail: "ok" };
        },
        inspectTailscaleFunnelRoute: async () => ({ checked: true, active: true, detail: "ok" }),
        checkLocalHealthy: async () => true,
      },
    });
    const log = () => readFileSync(file, "utf8").trim().split("\n");
    const status = "status --json";
    const launch = "funnel --https=8443 " + serverHandle.localBaseUrl;
    const url = "https://test.tail999.ts.net:8443";
    try {
      const snap = await controller.start({ mode: "tailscale", httpsPort: 8443, skipProbe: true, persist: false });
      expect(snap.publicUrl).toBe(url);
      await restored.promise;
      await probedAfterRestore.promise;
      expect(states).toEqual(["starting", "connected", "starting", "connected"]);
      expect(serverHandle.getPublicBaseUrl()).toBe(url);
      expect(log()).toEqual([status, launch, status, status, launch]);
    } finally {
      await controller.stop();
    }
  }, 15_000);

  test("deduplicates repeated degraded logs within 10m and logs recovery once on healthy probe", async () => {
    let fakeNow = Date.parse("2026-12-25T00:00:00.000Z");
    const logs: string[] = [];
    let probeIndex = 0;
    const allProbesDone = Promise.withResolvers<void>();

    const cfgDir = mkdtempSync(join(tmpdir(), "gemination-wd-dedup-"));
    tempDirs.push(cfgDir);

    const controller = new TunnelController({
      config: defaultConfig(),
      configDir: cfgDir,
      serverHandle: makeStubServerHandle() as never,
      watchdog: {
        enabled: true,
        probeIntervalMs: 50,
        degradedLogIntervalMs: 10 * 60 * 1000,
      },
      onStateChange(snap) {
        if (snap.probeStatus && probeIndex >= 12) {
          allProbesDone.resolve();
        }
      },
      deps: {
        now: () => fakeNow,
        logError: (msg) => logs.push(msg),
        startTailscaleFunnel: async () => ({
          provider: "tailscale",
          publicUrl: "https://dedup.tailnet.ts.net",
          stop: async () => {},
          restart: async () => {},
        }),
        inspectTailscaleFunnelRoute: async () => ({ checked: true, active: true, detail: "ok" }),
        probePublicEndpoint: async () => {
          probeIndex += 1;
          fakeNow += 30_000; // 30s per probe -> 10 probes = 5 minutes (< 10m)
          if (probeIndex <= 10) {
            return {
              ok: true,
              status: 200,
              latencyMs: 40 + probeIndex,
              degraded: true,
              detail: `외부 접속 부분 정상 (198.51.100.1=200(${40 + probeIndex}ms), 198.51.100.2=TIMEOUT(6000ms))`,
              targets: [
                { ip: "198.51.100.1", ok: true, status: 200, latencyMs: 40 + probeIndex, detail: "198.51.100.1=200" },
                { ip: "198.51.100.2", ok: false, latencyMs: 6000, detail: "198.51.100.2=TIMEOUT(6000ms)" },
              ],
            };
          }
          return {
            ok: true,
            status: 200,
            latencyMs: 25,
            degraded: false,
            detail: "외부 접속 확인됨 (198.51.100.1=200(25ms), 198.51.100.2=200(30ms))",
            targets: [
              { ip: "198.51.100.1", ok: true, status: 200, latencyMs: 25, detail: "198.51.100.1=200" },
              { ip: "198.51.100.2", ok: true, status: 200, latencyMs: 30, detail: "198.51.100.2=200" },
            ],
          };
        },
      },
    });

    try {
      await controller.start({ mode: "tailscale", skipProbe: true, persist: false });
      await Promise.race([
        allProbesDone.promise,
        new Promise((_, reject) => setTimeout(() => reject(new Error("dedup probe timeout")), 3_000)),
      ]);
      // Stop immediately so no extra probes fire after #12.
      await controller.stop();

      const degradedLogs = logs.filter((line) => line.includes("[tunnel-watchdog] 부분 저하 감지:"));
      const recoveryLogs = logs.filter((line) => line.includes("[tunnel-watchdog] 부분 저하 복구됨:"));
      expect(degradedLogs).toHaveLength(1);
      expect(recoveryLogs).toHaveLength(1);
    } finally {
      await controller.stop();
    }
  });

  test("emits a fresh degraded warning immediately when failing edge IP set changes or after 10m interval", async () => {
    let fakeNow = Date.parse("2026-12-25T01:00:00.000Z");
    const logs: string[] = [];
    let probeIndex = 0;
    const allProbesDone = Promise.withResolvers<void>();

    const cfgDir = mkdtempSync(join(tmpdir(), "gemination-wd-ipchange-"));
    tempDirs.push(cfgDir);

    const controller = new TunnelController({
      config: defaultConfig(),
      configDir: cfgDir,
      serverHandle: makeStubServerHandle() as never,
      watchdog: {
        enabled: true,
        probeIntervalMs: 50,
        degradedLogIntervalMs: 10 * 60 * 1000,
      },
      onStateChange(snap) {
        if (snap.probeStatus && probeIndex >= 4) {
          allProbesDone.resolve();
        }
      },
      deps: {
        now: () => fakeNow,
        logError: (msg) => logs.push(msg),
        startTailscaleFunnel: async () => ({
          provider: "tailscale",
          publicUrl: "https://ipchange.tailnet.ts.net",
          stop: async () => {},
          restart: async () => {},
        }),
        inspectTailscaleFunnelRoute: async () => ({ checked: true, active: true, detail: "ok" }),
        probePublicEndpoint: async () => {
          probeIndex += 1;
          if (probeIndex === 1) {
            // t = 0: failing IP 198.51.100.2 -> log #1
            return {
              ok: true,
              status: 200,
              latencyMs: 30,
              degraded: true,
              detail: "edge 198.51.100.2 down",
              targets: [
                { ip: "198.51.100.1", ok: true, status: 200, latencyMs: 30, detail: "ok" },
                { ip: "198.51.100.2", ok: false, latencyMs: 6000, detail: "timeout" },
              ],
            };
          }
          if (probeIndex === 2) {
            // t = +60s: same failing IP -> suppressed
            fakeNow += 60_000;
            return {
              ok: true,
              status: 200,
              latencyMs: 35,
              degraded: true,
              detail: "edge 198.51.100.2 still down",
              targets: [
                { ip: "198.51.100.1", ok: true, status: 200, latencyMs: 35, detail: "ok" },
                { ip: "198.51.100.2", ok: false, latencyMs: 6000, detail: "timeout" },
              ],
            };
          }
          if (probeIndex === 3) {
            // t = +120s: failing IP set changes to 203.0.113.9 -> log #2 immediately
            fakeNow += 60_000;
            return {
              ok: true,
              status: 200,
              latencyMs: 35,
              degraded: true,
              detail: "edge 203.0.113.9 down",
              targets: [
                { ip: "198.51.100.1", ok: true, status: 200, latencyMs: 35, detail: "ok" },
                { ip: "203.0.113.9", ok: false, latencyMs: 6000, detail: "timeout" },
              ],
            };
          }
          // t = +120s + 10m: same failing IP 203.0.113.9 after 10m -> log #3
          fakeNow += 10 * 60 * 1000;
          return {
            ok: true,
            status: 200,
            latencyMs: 35,
            degraded: true,
            detail: "edge 203.0.113.9 down after 10m",
            targets: [
              { ip: "198.51.100.1", ok: true, status: 200, latencyMs: 35, detail: "ok" },
              { ip: "203.0.113.9", ok: false, latencyMs: 6000, detail: "timeout" },
            ],
          };
        },
      },
    });

    try {
      await controller.start({ mode: "tailscale", skipProbe: true, persist: false });
      await Promise.race([
        allProbesDone.promise,
        new Promise((_, reject) => setTimeout(() => reject(new Error("ipchange probe timeout")), 3_000)),
      ]);
      await controller.stop();

      const degradedLogs = logs.filter((line) => line.includes("[tunnel-watchdog] 부분 저하 감지:"));
      expect(degradedLogs).toHaveLength(3);
      expect(degradedLogs[0]).toContain("edge 198.51.100.2 down");
      expect(degradedLogs[1]).toContain("edge 203.0.113.9 down");
      expect(degradedLogs[2]).toContain("edge 203.0.113.9 down after 10m");
    } finally {
      await controller.stop();
    }
  });
});

describe("probeHttpsViaIp", () => {
  test("enforces hard wall-clock timeout when a peer accepts TCP and stalls TLS", async () => {
    const sockets = new Set<Socket>();
    const server = createServer((socket) => {
      sockets.add(socket);
      socket.on("close", () => sockets.delete(socket));
    });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", () => resolve()));
    const addr = server.address();
    if (!addr || typeof addr === "string") {
      throw new Error("Expected TCP address");
    }

    try {
      const started = Date.now();
      const result = await probeHttpsViaIp(
        "127.0.0.1",
        new URL(`https://example.tailnet.ts.net:${addr.port}`),
        "/.well-known/oauth-protected-resource/mcp",
        150,
      );
      const elapsed = Date.now() - started;

      expect(result.ok).toBe(false);
      expect(result.detail).toMatch(/^127\.0\.0\.1=TIMEOUT\(\d+ms\)$/);
      expect(elapsed).toBeLessThan(1_500);
    } finally {
      for (const socket of sockets) socket.destroy();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  });
});
