import { afterEach, beforeAll, describe, expect, test } from "bun:test";
import { existsSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { createServer as createNetServer, type Server as NetServer } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { killProcessGracefully } from "../src/platform.ts";
import { makeMockCli, prepareMockCli, removeMockCliDir } from "./helpers/mock-cli.ts";

beforeAll(prepareMockCli, 120_000);

const tempDirs: string[] = [];

function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

// The OS hands out ephemeral ports to every process's connections, in sequence on
// Windows, so the ports just after a held ephemeral port, which the CLI probes and
// binds a moment later, can be taken in between. Hold a port below every default
// ephemeral range (Linux 32768+, macOS and Windows 49152+), with room for the CLI's
// scan of the next 20 ports.
async function holdPortBelowEphemeralRanges(): Promise<{ holder: NetServer; port: number }> {
  const start = 20_000 + Math.floor(Math.random() * 10_000);
  for (let port = start; port < 32_000; port += 1) {
    const holder = createNetServer();
    const listening = await new Promise<boolean>((resolveListen) => {
      holder.once("error", () => resolveListen(false));
      holder.listen(port, "127.0.0.1", () => resolveListen(true));
    });
    if (listening) return { holder, port };
  }
  throw new Error("No free port below the ephemeral port ranges");
}

async function stopCliProcess(proc: Bun.Subprocess): Promise<number> {
  if (process.platform === "win32") {
    killProcessGracefully(proc, true, "win32");
  } else {
    proc.kill("SIGTERM");
  }
  return await proc.exited;
}

function expectCleanStopExitCode(code: number): void {
  if (process.platform === "win32") {
    expect(typeof code).toBe("number");
  } else {
    expect(code).toBe(0);
  }
}

async function runChooseCli(options: {
  cfgDir: string;
  stdinLines: string[];
  extraEnv?: Record<string, string>;
  extraArgs?: string[];
  waitForText?: string;
}): Promise<{ stdout: string; stderr: string; exitCode: number }> {
  const proc = Bun.spawn(
    [
      "bun",
      "run",
      "src/cli.ts",
      "up",
      "--choose",
      "--port",
      "0",
      "--no-copy",
      "--config-dir",
      options.cfgDir,
      ...(options.extraArgs ?? []),
    ],
    {
      cwd: process.cwd(),
      stdin: "pipe",
      stdout: "pipe",
      stderr: "pipe",
      env: {
        ...process.env,
        GEMINATION_PIN: "",
        GEMINATION_SKIP_PROBE: "1",
        GEMINATION_NO_CAFFEINATE: "1",
        ...options.extraEnv,
      },
    },
  );

  proc.stdin.write(`${options.stdinLines.join("\n")}\n`);
  proc.stdin.end();

  const decoder = new TextDecoder();
  let stdout = "";
  let stderr = "";

  const readStderr = (async () => {
    const reader = proc.stderr.getReader();
    try {
      while (true) {
        const { value, done } = await reader.read();
        if (done) break;
        if (value) stderr += decoder.decode(value, { stream: true });
      }
    } finally {
      reader.releaseLock();
    }
  })();

  const reader = proc.stdout.getReader();
  const deadline = Date.now() + 10_000;
  let sawMarker = false;
  try {
    while (Date.now() < deadline) {
      const { value, done } = await reader.read();
      if (done) break;
      if (value) stdout += decoder.decode(value, { stream: true });
      if (options.waitForText && stdout.includes(options.waitForText)) {
        sawMarker = true;
        break;
      }
    }
  } finally {
    reader.releaseLock();
  }

  let exitCode: number;
  if (options.waitForText && sawMarker) {
    exitCode = await stopCliProcess(proc);
  } else {
    exitCode = await proc.exited;
  }
  await readStderr;
  return { stdout, stderr, exitCode };
}

afterEach(async () => {
  while (tempDirs.length > 0) {
    await removeMockCliDir(tempDirs.pop()!);
  }
});

describe("gemination CLI up onboarding & convenience flows", () => {
  test("auto-initializes config/state on first run and prints Gemini MCP URL + Dashboard + Approval Code", async () => {
    const cfgDir = makeTempDir("gemination-up-test-");

    const proc = Bun.spawn(
      ["bun", "run", "src/cli.ts", "up", "--tunnel", "none", "--port", "0", "--no-copy", "--config-dir", cfgDir],
      {
        cwd: process.cwd(),
        stdout: "pipe",
        stderr: "pipe",
        env: {
          ...process.env,
          GEMINATION_PIN: "",
          GEMINATION_SKIP_PROBE: "1",
          GEMINATION_NO_CAFFEINATE: "1",
        },
      },
    );

    let out = "";
    const reader = proc.stdout.getReader();
    const decoder = new TextDecoder();

    const deadline = Date.now() + 10_000;
    try {
      while (Date.now() < deadline) {
        const { value, done } = await reader.read();
        if (done) break;
        if (value) out += decoder.decode(value, { stream: true });
        if (out.includes("Press Ctrl+C to stop.")) break;
      }

      expect(out).toMatch(/Local MCP Server:\s+http:\/\/127\.0\.0\.1:\d+/);
      expect(out).toMatch(/Local Studio UI:\s+http:\/\/127\.0\.0\.1:\d+\//);
      expect(out).toMatch(/Gemini MCP URL:\s+http:\/\/127\.0\.0\.1:\d+\/mcp/);
      expect(out).toMatch(/Approval Code:\s+[2-9A-HJ-NP-Z]{4}-[2-9A-HJ-NP-Z]{4}-[2-9A-HJ-NP-Z]{4}/);
      expect(existsSync(join(cfgDir, "config.json"))).toBe(true);
      expect(existsSync(join(cfgDir, "state.json"))).toBe(true);
    } finally {
      reader.releaseLock();
      const code = await stopCliProcess(proc);
      expectCleanStopExitCode(code);
    }
  });

  test("interactive --choose menu allows picking Tailscale Funnel (choice 1) with mock Tailscale CLI", async () => {
    const cfgDir = makeTempDir("gemination-choose-ts-");
    const binDir = makeTempDir("gemination-ts-bin-");
    const fakeTailscale = makeMockCli(
      binDir,
      "tailscale",
      `const cmd = process.argv[2];
if (cmd === "status") {
  console.log('{"BackendState":"Running","Self":{"DNSName":"test-box.tail999.ts.net.","CapMap":{"https":[]}}}');
  process.exit(0);
}
if (cmd === "funnel") {
  console.log("Available on the internet:");
  console.log("https://test-box.tail999.ts.net/");
  process.on("SIGINT", () => process.exit(0));
  process.on("SIGTERM", () => process.exit(0));
  setInterval(() => {}, 1000);
} else {
  process.exit(1);
}
`,
    );

    const res = await runChooseCli({
      cfgDir,
      stdinLines: ["1"],
      extraEnv: { TAILSCALE_BIN: fakeTailscale },
      waitForText: "Press Ctrl+C to stop.",
    });

    expectCleanStopExitCode(res.exitCode);
    expect(res.stdout).toContain("Tailscale Funnel");
    expect(res.stdout).toContain("재시작할 때마다 gemini.google.com 커넥터를 다시 등록해야 합니다.");
    expect(res.stdout).toContain("Gemini MCP URL:      https://test-box.tail999.ts.net/mcp");
    expect(res.stdout).toContain("이 주소는 서버를 껐다 켜도 바뀌지 않으므로");

    const saved = JSON.parse(readFileSync(join(cfgDir, "config.json"), "utf8")) as { tunnelMode?: string };
    expect(saved.tunnelMode).toBe("tailscale");
  });

  test("interactive --choose menu allows picking Quick Tunnel (choice 2), prints restart warning & auto-PIN even when state exists", async () => {
    const cfgDir = makeTempDir("gemination-choose-cf-");
    const binDir = makeTempDir("gemination-cf-bin-");
    const fakeCloudflared = makeMockCli(
      binDir,
      "cloudflared",
      `console.error("INF +--------------------------------------------------------------------------------------------+");
console.error("INF |  https://mock-quick-tunnel-demo.trycloudflare.com                                          |");
process.on("SIGINT", () => process.exit(0));
process.on("SIGTERM", () => process.exit(0));
setInterval(() => {}, 1000);
`,
    );

    // Pre-create state.json via init so this simulates a subsequent Quick Tunnel restart
    const initProc = Bun.spawnSync(
      ["bun", "run", "src/cli.ts", "init", "--config-dir", cfgDir],
      { cwd: process.cwd(), stdout: "pipe", stderr: "pipe" },
    );
    expect(initProc.exitCode).toBe(0);

    const res = await runChooseCli({
      cfgDir,
      stdinLines: ["2"],
      extraEnv: { CLOUDFLARED_BIN: fakeCloudflared },
      waitForText: "Press Ctrl+C to stop.",
    });

    expectCleanStopExitCode(res.exitCode);
    expect(res.stdout).toContain("Gemini MCP URL:      https://mock-quick-tunnel-demo.trycloudflare.com/mcp");
    expect(res.stdout).toContain("[!] Quick Tunnel 안내 (중요):");
    expect(res.stdout).toContain("재시작할 때마다 gemini.google.com 커넥터 URL을 다시 등록해야 합니다.");
    expect(res.stdout).toMatch(/Approval Code:\s+[2-9A-HJ-NP-Z]{4}-[2-9A-HJ-NP-Z]{4}-[2-9A-HJ-NP-Z]{4}/);

    const saved = JSON.parse(readFileSync(join(cfgDir, "config.json"), "utf8")) as { tunnelMode?: string };
    expect(saved.tunnelMode).toBe("quick");
  });

  test("interactive --choose [s] wizard switches to safety preset and persists before starting", async () => {
    const cfgDir = makeTempDir("gemination-choose-wiz-");
    // [s] -> keep root (1) -> safety preset (2) -> then choose local-only (4)
    const res = await runChooseCli({
      cfgDir,
      stdinLines: ["s", "1", "2", "4"],
      waitForText: "Press Ctrl+C to stop.",
    });

    expectCleanStopExitCode(res.exitCode);
    expect(res.stdout).toContain("읽기 전용 (안전 모드)");
    const saved = JSON.parse(readFileSync(join(cfgDir, "config.json"), "utf8")) as {
      allowWrite: boolean;
      allowShell: boolean;
      tunnelMode?: string;
    };
    expect(saved.allowWrite).toBe(false);
    expect(saved.allowShell).toBe(false);
    expect(saved.tunnelMode).toBe("none");
  });

  test("interactive --choose menu allows clean cancel (q) without creating files", async () => {
    const cfgCancel = makeTempDir("gemination-choose-cancel-");
    const cancelRes = await runChooseCli({
      cfgDir: cfgCancel,
      stdinLines: ["q"],
    });
    expect(cancelRes.exitCode).toBe(0);
    expect(cancelRes.stdout).toContain("실행을 취소했습니다.");
    expect(existsSync(join(cfgCancel, "config.json"))).toBe(false);
    expect(existsSync(join(cfgCancel, "state.json"))).toBe(false);
  });

  test("config CLI subcommands update roots, read-only, secret-shield, and tunnel mode", () => {
    const cfgDir = makeTempDir("gemination-config-cmd-");
    const extraRoot = makeTempDir("gemination-extra-root-");

    const cmds: string[][] = [
      ["init", "--config-dir", cfgDir],
      ["config", "add-root", extraRoot, "--config-dir", cfgDir],
      ["config", "read-only", "on", "--config-dir", cfgDir],
      ["config", "secret-shield", "off", "--config-dir", cfgDir],
      ["config", "tunnel", "tailscale", "--config-dir", cfgDir],
    ];
    for (const args of cmds) {
      const res = Bun.spawnSync(["bun", "run", "src/cli.ts", ...args], {
        cwd: process.cwd(),
        stdout: "pipe",
        stderr: "pipe",
      });
      expect(res.exitCode).toBe(0);
    }

    const getRes = Bun.spawnSync(["bun", "run", "src/cli.ts", "config", "get", "--config-dir", cfgDir], {
      cwd: process.cwd(),
      stdout: "pipe",
      stderr: "pipe",
    });
    expect(getRes.exitCode).toBe(0);
    const parsed = JSON.parse(Buffer.from(getRes.stdout).toString("utf8")) as {
      allowWrite: boolean;
      shieldSecrets: boolean;
      tunnelMode: string;
      roots: string[];
    };
    expect(parsed.allowWrite).toBe(false);
    expect(parsed.shieldSecrets).toBe(false);
    expect(parsed.tunnelMode).toBe("tailscale");
    expect(parsed.roots.length).toBeGreaterThanOrEqual(2);
  });

  test("auto-shifts port when preferred port is already occupied", async () => {
    const cfgDir = makeTempDir("gemination-port-shift-");
    const { holder, port: heldPort } = await holdPortBelowEphemeralRanges();

    const proc = Bun.spawn(
      ["bun", "run", "src/cli.ts", "up", "--tunnel", "none", "--port", String(heldPort), "--no-copy", "--config-dir", cfgDir],
      {
        cwd: process.cwd(),
        stdout: "pipe",
        stderr: "pipe",
        env: {
          ...process.env,
          GEMINATION_PIN: "",
          GEMINATION_SKIP_PROBE: "1",
          GEMINATION_NO_CAFFEINATE: "1",
        },
      },
    );

    let out = "";
    let exited = "";
    const reader = proc.stdout.getReader();
    const decoder = new TextDecoder();
    const deadline = Date.now() + 10_000;
    let code: number;
    try {
      while (Date.now() < deadline) {
        const { value, done } = await reader.read();
        if (done) {
          exited = `exit code ${await proc.exited}, stderr: ${await new Response(proc.stderr).text()}`;
          break;
        }
        if (value) out += decoder.decode(value, { stream: true });
        if (out.includes("Press Ctrl+C to stop.")) break;
      }

      // The CLI keeps serving after it shifts the port; an early exit shows its code and stderr.
      expect(exited).toBe("");
      expect(out).toContain(`포트 ${heldPort}이 이미 사용 중이어서`);
      const shifted = out.match(/Gemini MCP URL:\s+http:\/\/127\.0\.0\.1:(\d+)\/mcp/)?.[1];
      expect(shifted).toBeDefined();
      expect(Number(shifted)).not.toBe(heldPort);
      // The banner alone does not show the CLI kept running: the shifted port must answer.
      const health = await fetch(`http://127.0.0.1:${shifted}/healthz`);
      expect(health.status).toBe(200);
      expect(await health.json()).toMatchObject({ ok: true, name: "gemination" });
    } finally {
      reader.releaseLock();
      code = await stopCliProcess(proc);
      await new Promise<void>((r) => holder.close(() => r()));
    }
    // Checked after cleanup so a failure above is reported rather than replaced.
    expectCleanStopExitCode(code);
  });

  test("gui subcommand serves ZCode-style Studio UI and shuts down cleanly", async () => {
    const cfgDir = makeTempDir("gemination-gui-cmd-");
    const proc = Bun.spawn(
      ["bun", "run", "src/cli.ts", "gui", "--port", "0", "--config-dir", cfgDir],
      {
        cwd: process.cwd(),
        stdout: "pipe",
        stderr: "pipe",
        env: {
          ...process.env,
          GEMINATION_PIN: "",
          GEMINATION_NO_OPEN: "1",
          GEMINATION_SKIP_PROBE: "1",
          GEMINATION_NO_CAFFEINATE: "1",
        },
      },
    );

    let out = "";
    const reader = proc.stdout.getReader();
    const decoder = new TextDecoder();
    const deadline = Date.now() + 10_000;
    try {
      while (Date.now() < deadline) {
        const { value, done } = await reader.read();
        if (done) break;
        if (value) out += decoder.decode(value, { stream: true });
        if (out.includes("Press Ctrl+C to stop.")) break;
      }

      expect(out).toContain("Gemination Studio GUI Ready");
      const urlMatch = out.match(/Studio UI URL:\s+(http:\/\/127\.0\.0\.1:\d+\/)/);
      const mcpMatch = out.match(/Local MCP URL:\s+(http:\/\/127\.0\.0\.1:\d+\/mcp)/);
      expect(urlMatch).not.toBeNull();
      expect(mcpMatch).not.toBeNull();
      expect(urlMatch![1]).not.toBe(mcpMatch![1]!.replace(/\/mcp$/, "/"));
      const res = await fetch(urlMatch![1]!);
      expect(res.status).toBe(200);
      expect(await res.text()).toContain("Gemination");
      const mcpRoot = await fetch(mcpMatch![1]!.replace(/\/mcp$/, "/"));
      expect(mcpRoot.status).toBe(404);
      const studioStatus = await fetch(`${urlMatch![1]!}_local/status`);
      expect(studioStatus.status).toBe(200);
      const studioJson = (await studioStatus.json()) as {
        tunnelState?: { state?: string; mode?: string };
      };
      expect(studioJson.tunnelState?.state).toBe("idle");
      expect(studioJson.tunnelState?.mode).toBe("none");
      expect(existsSync(join(cfgDir, "config.json"))).toBe(true);
      expect(existsSync(join(cfgDir, "state.json"))).toBe(true);
    } finally {
      reader.releaseLock();
      const code = await stopCliProcess(proc);
      expectCleanStopExitCode(code);
    }
  });

  test("serve --tunnel none ignores stale saved publicUrl and starts local-only", async () => {
    const cfgDir = makeTempDir("gemination-local-none-");
    writeFileSync(
      join(cfgDir, "config.json"),
      JSON.stringify({
        port: 0,
        host: "127.0.0.1",
        roots: [cfgDir],
        tunnelMode: "custom",
        publicUrl: "https://stale-custom.example.com",
        allowShell: true,
        allowWrite: true,
        shieldSecrets: true,
        keepAwake: false,
        extraRedirectHosts: [],
        commandTimeoutMs: 30000,
        maxOutputBytes: 65536,
      }),
      "utf8",
    );

    const proc = Bun.spawn(
      ["bun", "run", "src/cli.ts", "serve", "--tunnel", "none", "--no-prompt", "--config-dir", cfgDir],
      {
        cwd: process.cwd(),
        stdout: "pipe",
        stderr: "pipe",
        env: {
          ...process.env,
          GEMINATION_PIN: "",
          GEMINATION_SKIP_PROBE: "1",
          GEMINATION_NO_CAFFEINATE: "1",
        },
      },
    );

    let out = "";
    const reader = proc.stdout.getReader();
    const decoder = new TextDecoder();
    const deadline = Date.now() + 10_000;
    try {
      while (Date.now() < deadline) {
        const { value, done } = await reader.read();
        if (done) break;
        if (value) out += decoder.decode(value, { stream: true });
        if (out.includes("Press Ctrl+C to stop.")) break;
      }

      expect(out).not.toContain("stale-custom.example.com");
      expect(out).toMatch(/Gemini MCP URL:\s+http:\/\/127\.0\.0\.1:\d+\/mcp/);
    } finally {
      reader.releaseLock();
      const code = await stopCliProcess(proc);
      expectCleanStopExitCode(code);
    }
  });
});
