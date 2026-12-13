import { afterEach, describe, expect, spyOn, test } from "bun:test";
import * as accounts from "../src/accounts.ts";
import { RotationCoreUnavailable } from "../src/rotation-client.ts";
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { defaultConfig, resolveConfigDir } from "../src/config.ts";
import { startGeminationHttpServer } from "../src/http-server.ts";
import { type FileReceipt, withFileReceiptWriter } from "../src/file-receipts.ts";
import {
  acquireInstanceLock,
  InstanceAlreadyRunningError,
  LOCK_FILENAME,
  readInstanceLock,
} from "../src/lock.ts";
import { OAuthServer, type OAuthSummary } from "../src/oauth.ts";
import { ProcessManager } from "../src/process-manager.ts";
import { AuditLogger } from "../src/security.ts";
import { TunnelController } from "../src/tunnel-controller.ts";
import {
  getBackgroundServiceStatus,
  getLaunchAgentStatus,
  installBackgroundService,
  installLaunchAgent,
  renderLaunchAgentPlist,
  renderSystemdUserUnit,
  renderWindowsStartupVbs,
  uninstallBackgroundService,
  uninstallLaunchAgent,
} from "../src/service.ts";
import { readStudioState, updateStudioState, type StudioState } from "../src/studio-state.ts";
import { probePublicEndpoint } from "../src/tunnel.ts";

const tempDirs: string[] = [];

function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

async function getStudioStatus(baseUrl: string): Promise<{
  studioState: StudioState | null;
  oauthSummary: OAuthSummary;
  fileReceipts: FileReceipt[] | null;
}> {
  const response = await fetch(`${baseUrl}/_local/status`);
  expect(response.status).toBe(200);
  return response.json();
}

afterEach(() => {
  while (tempDirs.length > 0) {
    rmSync(tempDirs.pop()!, { recursive: true, force: true });
  }
});

describe("Profile config resolution, lockfile, and LaunchAgent helpers", () => {
  test("resolveConfigDir isolates named profiles and rejects invalid names or conflicts", () => {
    const prevEnv = process.env.GEMINATION_CONFIG_DIR;
    const baseDir = makeTempDir("gemination-profiles-base-");
    process.env.GEMINATION_CONFIG_DIR = baseDir;
    try {
      expect(resolveConfigDir({ profile: "work-1" })).toBe(join(baseDir, "profiles", "work-1"));
      expect(() => resolveConfigDir({ profile: "../evil" })).toThrow();
      expect(() => resolveConfigDir({ configDir: baseDir, profile: "work" })).toThrow();
    } finally {
      if (prevEnv === undefined) delete process.env.GEMINATION_CONFIG_DIR;
      else process.env.GEMINATION_CONFIG_DIR = prevEnv;
    }
  });

  test("acquireInstanceLock detects live owner, recovers stale lock, and verifies ownership on release", () => {
    const cfgDir = makeTempDir("gemination-lock-test-");

    const lock1 = acquireInstanceLock(cfgDir, { port: 3847, tunnelMode: "none" });
    lock1.update({ localBaseUrl: "http://127.0.0.1:3847", publicBaseUrl: "https://demo.ts.net" });
    expect(readInstanceLock(cfgDir).running).toBe(true);

    expect(() => acquireInstanceLock(cfgDir, { port: 3848 })).toThrow(InstanceAlreadyRunningError);
    lock1.release();
    expect(readInstanceLock(cfgDir).running).toBe(false);

    // Simulate crashed dead PID lockfile
    writeFileSync(
      join(cfgDir, LOCK_FILENAME),
      JSON.stringify({ pid: 999999, instanceId: "dead-inst", port: 3847, startedAt: new Date().toISOString() }),
      "utf8",
    );
    const lock2 = acquireInstanceLock(cfgDir, { port: 3847 });
    expect(readInstanceLock(cfgDir).running).toBe(true);
    lock2.release();
    expect(existsSync(join(cfgDir, LOCK_FILENAME))).toBe(false);
  });

  test("LaunchAgent plist generation, install, status, and uninstall work in isolated temp dir", () => {
    if (process.platform !== "darwin") return;
    const cfgDir = makeTempDir("gemination-svc-cfg-");
    const agentsDir = makeTempDir("gemination-svc-agents-");

    const plist = renderLaunchAgentPlist({
      projectRoot: process.cwd(),
      configDir: cfgDir,
      port: 3847,
      tunnelMode: "tailscale",
      profile: "personal",
      bunPath: "/opt/homebrew/bin/bun",
      launchAgentsDir: agentsDir,
      skipLaunchctl: true,
    });
    expect(plist).toContain("<string>com.gemination.agent.personal</string>");
    expect(plist).toContain("<string>--tunnel</string>");
    expect(plist).toContain("<string>tailscale</string>");
    expect(plist).toContain("<string>--no-prompt</string>");

    const installed = installLaunchAgent({
      projectRoot: process.cwd(),
      configDir: cfgDir,
      port: 3847,
      tunnelMode: "tailscale",
      profile: "personal",
      launchAgentsDir: agentsDir,
      skipLaunchctl: true,
    });
    expect(installed.installed).toBe(true);
    expect(existsSync(installed.plistPath)).toBe(true);

    const status = getLaunchAgentStatus({
      configDir: cfgDir,
      profile: "personal",
      launchAgentsDir: agentsDir,
      skipLaunchctl: true,
    });
    expect(status.installed).toBe(true);

    const un = uninstallLaunchAgent({
      configDir: cfgDir,
      profile: "personal",
      launchAgentsDir: agentsDir,
      skipLaunchctl: true,
    });
    expect(un.removed).toBe(true);
    expect(un.status.installed).toBe(false);
  });

  test("Cross-platform background service render, install, status, and uninstall work for systemd & Windows Startup", () => {
    const cfgDir = makeTempDir("gemination-xsvc-cfg-");
    const unitDir = makeTempDir("gemination-xsvc-unit-");
    const startupDir = makeTempDir("gemination-xsvc-win-");

    const unit = renderSystemdUserUnit({
      projectRoot: process.cwd(),
      configDir: cfgDir,
      port: 3847,
      tunnelMode: "tailscale",
      profile: "linux-prof",
      bunPath: "/usr/local/bin/bun",
      serviceDir: unitDir,
      platform: "linux",
      skipServiceControl: true,
    });
    expect(unit).toContain("ExecStart=");
    expect(unit).toContain("GEMINATION_SERVICE_MODE=1");
    expect(unit).toContain('"--tunnel" "tailscale"');

    const vbs = renderWindowsStartupVbs({
      projectRoot: process.cwd(),
      configDir: cfgDir,
      port: 3847,
      tunnelMode: "tailscale",
      profile: "win-prof",
      bunPath: "C:\\Users\\demo\\.bun\\bin\\bun.exe",
      serviceDir: startupDir,
      platform: "win32",
      skipServiceControl: true,
    });
    expect(vbs).toContain("WScript.Shell");
    expect(vbs).toContain('env("GEMINATION_SERVICE_MODE") = "1"');
    expect(vbs).toContain("--no-prompt");

    const linInstall = installBackgroundService({
      projectRoot: process.cwd(),
      configDir: cfgDir,
      port: 3847,
      tunnelMode: "none",
      profile: "linux-prof",
      serviceDir: unitDir,
      platform: "linux",
      skipServiceControl: true,
    });
    expect(linInstall.kind).toBe("systemd");
    expect(linInstall.installed).toBe(true);
    expect(existsSync(linInstall.servicePath)).toBe(true);
    const linStatus = getBackgroundServiceStatus({
      configDir: cfgDir,
      profile: "linux-prof",
      serviceDir: unitDir,
      platform: "linux",
      skipServiceControl: true,
    });
    expect(linStatus.installed).toBe(true);
    const linUn = uninstallBackgroundService({
      configDir: cfgDir,
      profile: "linux-prof",
      serviceDir: unitDir,
      platform: "linux",
      skipServiceControl: true,
    });
    expect(linUn.removed).toBe(true);

    const winInstall = installBackgroundService({
      projectRoot: process.cwd(),
      configDir: cfgDir,
      port: 3847,
      tunnelMode: "none",
      profile: "win-prof",
      serviceDir: startupDir,
      platform: "win32",
      skipServiceControl: true,
    });
    expect(winInstall.kind).toBe("windows-startup");
    expect(winInstall.installed).toBe(true);
    expect(existsSync(winInstall.servicePath)).toBe(true);
    const winUn = uninstallBackgroundService({
      configDir: cfgDir,
      profile: "win-prof",
      serviceDir: startupDir,
      platform: "win32",
      skipServiceControl: true,
    });
    expect(winUn.removed).toBe(true);
  });

  test("probePublicEndpoint verifies valid RFC 9728 metadata and flags errors", async () => {
    const server = Bun.serve({
      hostname: "127.0.0.1",
      port: 0,
      fetch(req) {
        const url = new URL(req.url);
        if (url.pathname === "/.well-known/oauth-protected-resource/mcp") {
          return Response.json({ resource: `${url.origin}/mcp` });
        }
        return new Response("no", { status: 404 });
      },
    });
    try {
      const ok = await probePublicEndpoint(`http://127.0.0.1:${server.port}`, {
        maxAttempts: 1,
        skipDnsWait: true,
      });
      expect(ok.ok).toBe(true);
      expect(ok.status).toBe(200);

      const fail = await probePublicEndpoint("http://127.0.0.1:1", {
        maxAttempts: 1,
        timeoutMs: 600,
        skipDnsWait: true,
      });
      expect(fail.ok).toBe(false);
    } finally {
      await server.stop(true);
    }
  });
});

describe("Local-only management dashboard & control endpoints", () => {
  test("status survives missing rotation-core, blocks account writes and recovers", async () => {
    const configDir = makeTempDir("gemination-missing-core-");
    const config = { ...defaultConfig(), port: 0, roots: [makeTempDir("gemination-work-")] };
    const server = startGeminationHttpServer({
      config, configDir, oauth: new OAuthServer(configDir, config),
      audit: new AuditLogger(configDir), processManager: new ProcessManager(),
    });
    const snapshot = spyOn(accounts, "getAccountsSnapshot").mockRejectedValue(new RotationCoreUnavailable("private path"));
    const base = server.studioBaseUrl;
    try {
      const status = await fetch(base + "/_local/status");
      expect(status.status).toBe(200);
      expect(status.headers.get("content-type")).toContain("application/json");
      const data = await status.json();
      expect(data.ok).toBe(true);
      expect(data.studioBaseUrl).toBe(base);
      expect(data.studioState).toBeNull();
      expect(data.accounts).toEqual({ available: false, reason: "rotation_core_unavailable", hint: "bun run core:build" });
      const html = await (await fetch(base)).text();
      const csrf = html.match(/<meta name="gemination-csrf" content="([a-f0-9]+)">/)?.[1] ?? "";
      for (const [path, body] of [
        ["accounts/rotation", { enabled: true }], ["accounts/open", { name: "default" }],
        ["browser/open-gemini", {}], ["studio-state", { profile: "default", lastRoot: config.roots[0] }],
      ] as const) {
        const response = await fetch(base + "/_local/" + path, {
          method: "POST", headers: { "Content-Type": "application/json", "X-Gemination-Local-Token": csrf },
          body: JSON.stringify(body),
        });
        expect([path, response.status]).toEqual([path, 503]);
        expect((await response.json()).accounts).toEqual(data.accounts);
      }
      expect(existsSync(join(accounts.getAccountsBaseDir(configDir), "accounts.json"))).toBe(false);
      snapshot.mockRejectedValue(new Error("private path"));
      expect((await (await fetch(base + "/_local/status")).json()).accounts).toEqual({
        available: false, reason: "accounts_unavailable",
      });
      snapshot.mockRestore();
      expect((await getStudioStatus(base)).studioState).not.toBeNull();
    } finally {
      snapshot.mockRestore();
      await server.stop();
    }
  });

  test("Studio omits Git context until the repository discovered above the folder is approved", async () => {
    const repo = realpathSync(makeTempDir("gemination-studio-repo-"));
    const folder = join(repo, "approved folder");
    mkdirSync(folder);
    writeFileSync(join(folder, "note.txt"), "folder fixture\n");
    const sibling = join(repo, "sibling.txt");
    writeFileSync(sibling, "original fixture text\n");
    const runGit = (...args: string[]) => {
      const env = { ...process.env };
      for (const key of Object.keys(env)) {
        if (key.toUpperCase().startsWith("GIT_")) delete env[key];
      }
      env.GIT_CONFIG_NOSYSTEM = "1";
      env.GIT_CONFIG_GLOBAL = join(repo, "unused-config");
      env.GIT_TEMPLATE_DIR = "";
      const result = Bun.spawnSync([
        "git", "-c", "user.name=Git Fixture", "-c", "user.email=fixture@example.invalid",
        "-c", "commit.gpgSign=false", ...args,
      ], { cwd: repo, env, stdout: "pipe", stderr: "pipe" });
      if (result.exitCode !== 0) throw new Error(result.stderr.toString());
    };
    runGit("init", "-q", "-b", "main");
    runGit("add", "sibling.txt");
    runGit("commit", "-qm", "initial fixture");
    writeFileSync(sibling, "edited sibling fixture\n");

    const configDir = makeTempDir("gemination-studio-repo-cfg-");
    const config = { ...defaultConfig(), port: 0, roots: [folder], allowShell: false };
    const server = startGeminationHttpServer({
      config, configDir, oauth: new OAuthServer(configDir, config),
      audit: new AuditLogger(configDir), processManager: new ProcessManager(),
    });
    try {
      const base = server.studioBaseUrl;
      const html = await (await fetch(base)).text();
      const csrf = html.match(/<meta name="gemination-csrf" content="([a-f0-9]+)">/)?.[1] ?? "";
      const post = (route: string, body: Record<string, unknown>) => fetch(`${base}${route}`, {
        method: "POST",
        headers: { "Content-Type": "application/json", "X-Gemination-Local-Token": csrf },
        body: JSON.stringify(body),
      });
      const pack = async () => {
        const response = await post("/_local/context-pack", { root: folder, prompt: "Summarize the workspace." });
        expect(response.status).toBe(200);
        const { composedPrompt }: { composedPrompt: string } = await response.json();
        return composedPrompt;
      };
      const preview = () => fetch(`${base}/_local/git?root=${encodeURIComponent(folder)}`);
      const limited = await pack();
      expect(limited).toContain("note.txt");
      expect(limited).toContain("Summarize the workspace.");
      expect(limited).not.toContain("sibling.txt");
      expect(limited).not.toContain("edited sibling fixture");
      expect((await preview()).status).toBe(403);

      expect((await post("/_local/roots", { action: "add", path: repo })).status).toBe(200);
      expect(await pack()).toContain("+edited sibling fixture");
      const approved = await preview();
      expect(approved.status).toBe(200);
      expect(await approved.json()).toMatchObject({
        isGitRepo: true,
        status: expect.stringContaining("sibling.txt"),
        diff: expect.stringContaining("+edited sibling fixture"),
      });
    } finally {
      await server.stop();
    }
  });

  test("dashboard blocks proxied/external requests, gates POSTs with CSRF, and mutates settings/roots/PIN/tokens", async () => {
    const ws1 = realpathSync(makeTempDir("gemination-dash-ws1-"));
    const ws2 = realpathSync(makeTempDir("gemination-dash-ws2-"));
    const cfgDir = makeTempDir("gemination-dash-cfg-");

    const cfg = defaultConfig();
    cfg.port = 0;
    cfg.roots = [ws1];
    const oauth = new OAuthServer(cfgDir, cfg);
    const initialPin = oauth.resetPin("2345-6789-ABCD");
    const pm = new ProcessManager();
    const audit = new AuditLogger(cfgDir);
    audit.log({ tool: "read_file", ok: true, durationMs: 4, summary: "read README.md" });

    const server = startGeminationHttpServer({
      config: cfg,
      configDir: cfgDir,
      oauth,
      audit,
      processManager: pm,
      initialPublicBaseUrl: "https://demo-node.tail999.ts.net",
      runtimeMeta: {
        tunnelMode: "tailscale",
        keepAwake: true,
        initialPin,
      },
    });
    const tunnelController = new TunnelController({
      config: cfg,
      configDir: cfgDir,
      serverHandle: server,
    });
    server.setTunnelController(tunnelController);

    const studioBase = server.studioBaseUrl;
    const mcpBase = server.localBaseUrl;

    try {
      // 1a. Public/tunneled MCP listener MUST NOT serve "/" or "/_local/*" even on direct loopback
      const mcpRootRes = await fetch(`${mcpBase}/`);
      expect(mcpRootRes.status).toBe(404);
      expect(mcpRootRes.headers.get("access-control-allow-origin")).toBeNull();

      const mcpLocalRes = await fetch(`${mcpBase}/_local/status`);
      expect(mcpLocalRes.status).toBe(404);

      const mcpAssetRes = await fetch(`${mcpBase}/_local/assets/styles.css`);
      expect(mcpAssetRes.status).toBe(404);

      const healthRes = await fetch(`${mcpBase}/healthz`);
      expect(healthRes.status).toBe(200);
      expect(healthRes.headers.get("access-control-allow-origin")).toBeNull();
      const healthJson = (await healthRes.json()) as Record<string, unknown>;
      expect(healthJson.ok).toBe(true);
      expect(healthJson.publicBaseUrl).toBeUndefined();
      expect(healthJson.mcpUrl).toBeUndefined();

      // 1b. Studio listener rejects proxied, wrong-host, cross-site, and OPTIONS requests with no CORS
      const viaCf = await fetch(`${studioBase}/`, {
        headers: { "cf-connecting-ip": "1.2.3.4" },
      });
      expect(viaCf.status).toBe(404);

      const viaWrongHost = await fetch(`${studioBase}/_local/status`, {
        headers: { Host: "demo-node.tail999.ts.net" },
      });
      expect(viaWrongHost.status).toBe(404);

      const viaCrossSite = await fetch(`${studioBase}/_local/status`, {
        headers: { "Sec-Fetch-Site": "cross-site" },
      });
      expect(viaCrossSite.status).toBe(404);

      const optionsRes = await fetch(`${studioBase}/_local/status`, { method: "OPTIONS" });
      expect(optionsRes.status).toBe(405);
      expect(optionsRes.headers.get("access-control-allow-origin")).toBeNull();

      // 2. Direct loopback GET "/" + CSS/JS assets on Studio port return 200 without CORS
      const dashRes = await fetch(`${studioBase}/`);
      expect(dashRes.status).toBe(200);
      expect(dashRes.headers.get("access-control-allow-origin")).toBeNull();
      const html = await dashRes.text();
      expect(html).toContain("Gemination");
      const tokenMatch = html.match(/<meta name="gemination-csrf" content="([a-f0-9]+)">/);
      expect(tokenMatch).not.toBeNull();
      const csrf = tokenMatch![1]!;

      const cssRes = await fetch(`${studioBase}/_local/assets/styles.css`);
      expect(cssRes.status).toBe(200);
      expect(await cssRes.text()).toContain("--page:");

      const jsRes = await fetch(`${studioBase}/_local/assets/app.js`);
      expect(jsRes.status).toBe(200);
      expect(await jsRes.text()).toContain("CSRF_TOKEN");

      // 3. Direct GET /_local/status returns state + OAuth events/clients + browser profile + recentAudit
      const statusRes = await fetch(`${studioBase}/_local/status`);
      expect(statusRes.status).toBe(200);
      const statusJson = (await statusRes.json()) as {
        mcpUrl: string;
        studioBaseUrl: string;
        latestPin: string;
        oauthClients: Array<{ clientId: string }>;
        oauthEvents: Array<{ kind: string }>;
        browserProfile: { profileDir: string };
        recentAudit: Array<{ tool: string }>;
      };
      expect(statusJson.mcpUrl).toBe("https://demo-node.tail999.ts.net/mcp");
      expect(statusJson.studioBaseUrl).toBe(studioBase);
      expect(statusJson.latestPin).toBe("2345-6789-ABCD");
      expect(statusJson.oauthClients.length).toBeGreaterThanOrEqual(1);
      expect(statusJson.oauthEvents.length).toBeGreaterThanOrEqual(1);
      expect(statusJson.browserProfile.profileDir).toContain("browser-profile");
      expect(statusJson.recentAudit[0]?.tool).toBe("read_file");

      // 3b. Workspace file explorer & Secret Shield preview + path traversal rejection
      writeFileSync(
        join(ws1, "secret.env"),
        "OPENAI_API_KEY=sk-proj-abcdefghijklmnopqrstuvwxyz0123456789ABCD\nPORT=3847\n",
        "utf8",
      );
      const filesRes = await fetch(`${studioBase}/_local/files?root=${encodeURIComponent(ws1)}`);
      expect(filesRes.status).toBe(200);
      const filesJson = (await filesRes.json()) as { entries: Array<{ name: string }> };
      expect(filesJson.entries.some((e) => e.name === "secret.env")).toBe(true);

      const previewRes = await fetch(
        `${studioBase}/_local/file-content?root=${encodeURIComponent(ws1)}&path=${encodeURIComponent(join(ws1, "secret.env"))}`,
      );
      expect(previewRes.status).toBe(200);
      const previewJson = (await previewRes.json()) as { content: string };
      expect(previewJson.content).toContain("[OpenAI key hidden]");
      expect(previewJson.content).not.toContain("sk-proj-");

      const outsideFile = join(makeTempDir("gemination-outside-"), "outside.txt");
      writeFileSync(outsideFile, "outside\n", "utf8");
      const traversalRes = await fetch(
        `${studioBase}/_local/file-content?root=${encodeURIComponent(ws1)}&path=${encodeURIComponent(outsideFile)}`,
      );
      expect(traversalRes.status).toBe(403);

      const gitRes = await fetch(`${studioBase}/_local/git?root=${encodeURIComponent(ws1)}`);
      expect(gitRes.status).toBe(200);

      // 3c. Runtime TunnelController start (custom + none) & stop via Studio API
      const prevSkip = process.env.GEMINATION_SKIP_PROBE;
      process.env.GEMINATION_SKIP_PROBE = "1";
      try {
        const startCustomRes = await fetch(`${studioBase}/_local/tunnel/start`, {
          method: "POST",
          headers: {
            "Content-Type": "application/json",
            "X-Gemination-Local-Token": csrf,
          },
          body: JSON.stringify({ mode: "custom", publicUrl: "https://studio-custom.example.com/mcp" }),
        });
        expect(startCustomRes.status).toBe(200);
        expect(server.getPublicBaseUrl()).toBe("https://studio-custom.example.com");

        const stopTunnelRes = await fetch(`${studioBase}/_local/tunnel/stop`, {
          method: "POST",
          headers: { "X-Gemination-Local-Token": csrf },
        });
        expect(stopTunnelRes.status).toBe(200);
        expect(server.getPublicBaseUrl()).toBe(server.localBaseUrl);
      } finally {
        if (prevSkip === undefined) delete process.env.GEMINATION_SKIP_PROBE;
        else process.env.GEMINATION_SKIP_PROBE = prevSkip;
      }

      // 3d. Process manager stop endpoint
      const procInfo = pm.start('bun -e "setInterval(() => {}, 1000)"', ws1);
      const stopProcRes = await fetch(`${studioBase}/_local/processes/stop`, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          "X-Gemination-Local-Token": csrf,
        },
        body: JSON.stringify({ id: procInfo.id }),
      });
      expect(stopProcRes.status).toBe(200);

      // 4. POST without CSRF fails with 403
      const noCsrf = await fetch(`${studioBase}/_local/rotate-pin`, { method: "POST" });
      expect(noCsrf.status).toBe(403);

      // 5. POST with CSRF rotates PIN, toggles settings, manages roots, revokes tokens
      const rotRes = await fetch(`${studioBase}/_local/rotate-pin`, {
        method: "POST",
        headers: { "X-Gemination-Local-Token": csrf },
      });
      expect(rotRes.status).toBe(200);
      const rotJson = (await rotRes.json()) as { pin: string };
      expect(rotJson.pin).not.toBe("2345-6789-ABCD");

      const settingsRes = await fetch(`${studioBase}/_local/settings`, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          "X-Gemination-Local-Token": csrf,
        },
        body: JSON.stringify({ allowWrite: false, shieldSecrets: false }),
      });
      expect(settingsRes.status).toBe(200);
      const savedCfg = JSON.parse(readFileSync(join(cfgDir, "config.json"), "utf8")) as {
        allowWrite: boolean;
        shieldSecrets: boolean;
      };
      expect(savedCfg.allowWrite).toBe(false);
      expect(savedCfg.shieldSecrets).toBe(false);

      const addRootRes = await fetch(`${studioBase}/_local/roots`, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          "X-Gemination-Local-Token": csrf,
        },
        body: JSON.stringify({ action: "add", path: ws2 }),
      });
      expect(addRootRes.status).toBe(200);
      expect(cfg.roots).toContain(ws2);

      const rmRootRes = await fetch(`${studioBase}/_local/roots`, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          "X-Gemination-Local-Token": csrf,
        },
        body: JSON.stringify({ action: "remove", path: ws1 }),
      });
      expect(rmRootRes.status).toBe(200);
      expect(cfg.roots).toEqual([ws2]);

      // Removing last remaining root must fail
      const rmLastRes = await fetch(`${studioBase}/_local/roots`, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          "X-Gemination-Local-Token": csrf,
        },
        body: JSON.stringify({ action: "remove", path: ws2 }),
      });
      expect(rmLastRes.status).toBe(400);

      const revokeRes = await fetch(`${studioBase}/_local/revoke-all`, {
        method: "POST",
        headers: { "X-Gemination-Local-Token": csrf },
      });
      expect(revokeRes.status).toBe(200);
    } finally {
      pm.stopAll();
      await server.stop();
    }
  });
});

describe("Studio setup and file receipts", () => {
  test("a refused browser profile is a JSON conflict on each Studio open route; a bad selection leaves status usable", async () => {
    const workspace = realpathSync(makeTempDir("studio-browser-work-"));
    const configDir = makeTempDir("studio-browser-config-");
    const unowned = makeTempDir("studio-browser-unowned-");
    writeFileSync(join(unowned, "Local State"), "fixture, not a profile");
    const config = { ...defaultConfig(), roots: [workspace], port: 0 };
    const server = startGeminationHttpServer({ config, configDir, oauth: new OAuthServer(configDir, config),
      audit: new AuditLogger(configDir), processManager: new ProcessManager() });
    const names = ["CI", "GEMINATION_NO_OPEN", "GEMINATION_BROWSER", "GEMINATION_CHROME_BIN", "GEMINATION_BROWSER_PROFILE_DIR"] as const;
    const previous = names.map(name => [name, process.env[name]] as const);
    try {
      delete process.env.CI;
      delete process.env.GEMINATION_NO_OPEN;
      process.env.GEMINATION_BROWSER = "chrome";
      process.env.GEMINATION_CHROME_BIN = process.execPath;
      process.env.GEMINATION_BROWSER_PROFILE_DIR = unowned;
      const page = await (await fetch(server.studioBaseUrl)).text();
      const token = /<meta name="gemination-csrf" content="([a-f0-9]+)">/.exec(page)?.[1];
      if (!token) throw new Error("missing Studio CSRF token");
      for (const [path, body] of [
        ["browser/open-gemini", { mode: "dedicated" }],
        ["browser/open-gemini", { profile: "default", lastRoot: workspace, newChat: true }],
        ["accounts/open", { name: "default" }],
      ] as const) {
        const response = await fetch(`${server.studioBaseUrl}/_local/${path}`, { method: "POST",
          headers: { "Content-Type": "application/json", "X-Gemination-Local-Token": token }, body: JSON.stringify(body) });
        expect(response.status).toBe(409);
        expect(await response.json()).toMatchObject({ error: expect.stringContaining("existing browser profile") });
      }
      expect(readdirSync(unowned)).toEqual(["Local State"]);
      process.env.GEMINATION_BROWSER = "firefox";
      const status = await fetch(`${server.studioBaseUrl}/_local/status`);
      expect(status.status).toBe(200);
      expect(await status.json()).toMatchObject({ browserProfile: { chromeAvailable: false, error: expect.stringContaining("GEMINATION_BROWSER") } });
    } finally {
      for (const [name, value] of previous) {
        if (value === undefined) delete process.env[name];
        else process.env[name] = value;
      }
      await server.stop();
    }
  });

  test("remembers the chat and workspace only for the current profile and approved roots", async () => {
    const ws1 = realpathSync(makeTempDir("gemination-studio-ws1-"));
    const ws2 = realpathSync(makeTempDir("gemination-studio-ws2-"));
    const configDir = makeTempDir("gemination-studio-prefs-");
    const config = { ...defaultConfig(), port: 0, roots: [ws1, ws2] };
    const otherProfile = updateStudioState(configDir, "other", {
      lastRoot: ws2,
      geminiChatUrl: "https://gemini.google.com/app/other-chat",
    });
    const server = startGeminationHttpServer({
      config,
      configDir,
      oauth: new OAuthServer(configDir, config),
      audit: new AuditLogger(configDir),
      processManager: new ProcessManager(),
    });
    const previousNoOpen = process.env.GEMINATION_NO_OPEN;
    process.env.GEMINATION_NO_OPEN = "1";
    try {
      const html = await (await fetch(server.studioBaseUrl)).text();
      const token = html.match(/<meta name="gemination-csrf" content="([a-f0-9]+)">/)![1]!;
      const post = (path: string, body: Record<string, unknown>) => fetch(`${server.studioBaseUrl}${path}`, {
        method: "POST",
        headers: { "Content-Type": "application/json", "X-Gemination-Local-Token": token },
        body: JSON.stringify(body),
      });
      const status = () => getStudioStatus(server.studioBaseUrl);
      expect((await status()).studioState).toMatchObject({ profile: "default", lastRoot: null, geminiChatUrl: null });

      const savedUrl = "https://gemini.google.com/u/2/app/saved-chat";
      for (const geminiChatUrl of [
        "http://gemini.google.com/app/saved-chat",
        "https://gemini.google.com.invalid/app/saved-chat",
        "https://user:password@gemini.google.com/app/saved-chat",
        "https://gemini.google.com/settings",
        "https://gemini.google.com/app",
        "https://gemini.google.com/u/2/app/",
        `${savedUrl}?token=fake-token`,
        `${savedUrl}#fragment`,
      ]) {
        const rejected = await post("/_local/studio-state", { profile: "default", geminiChatUrl });
        expect(rejected.status).toBe(400);
      }
      expect((await post("/_local/studio-state", { profile: "other", geminiChatUrl: savedUrl })).status).toBe(409);
      expect((await post("/_local/studio-state", { profile: "default", lastRoot: ws2, geminiChatUrl: savedUrl })).status).toBe(200);
      expect((await status()).studioState).toMatchObject({ profile: "default", lastRoot: ws2, geminiChatUrl: savedUrl });
      expect(readStudioState(configDir, "other")).toEqual(otherProfile);
      if (process.platform !== "win32") {
        expect(statSync(join(configDir, "studio-state.json")).mode & 0o777).toBe(0o600);
      }

      const resumed = await post("/_local/browser/open-gemini", { profile: "default", lastRoot: ws2, newChat: false });
      expect(resumed.status).toBe(200);
      expect(await resumed.json()).toMatchObject({ opened: false, account: "default", url: savedUrl, resumedChat: true });
      const fresh = await post("/_local/browser/open-gemini", { profile: "default", lastRoot: ws2, newChat: true });
      expect(fresh.status).toBe(200);
      expect(await fresh.json()).toMatchObject({ opened: false, account: "default", url: "https://gemini.google.com/u/2/app", resumedChat: false });
      expect((await status()).studioState).toMatchObject({ geminiChatUrl: savedUrl });

      expect((await post("/_local/roots", { action: "remove", path: ws2 })).status).toBe(200);
      expect((await status()).studioState).toMatchObject({ lastRoot: null, geminiChatUrl: savedUrl });
      expect((await post("/_local/browser/open-gemini", { profile: "default", lastRoot: ws2, newChat: false })).status).toBe(403);
      expect((await post("/_local/studio-state", { profile: "default", geminiChatUrl: null })).status).toBe(200);
      expect((await status()).studioState).toMatchObject({ geminiChatUrl: null });
    } finally {
      if (previousNoOpen === undefined) delete process.env.GEMINATION_NO_OPEN;
      else process.env.GEMINATION_NO_OPEN = previousNoOpen;
      await server.stop();
    }
  });

  test("reads a bare app address saved by an earlier version as no remembered chat", () => {
    const ws = realpathSync(makeTempDir("gemination-studio-legacy-ws-"));
    const configDir = makeTempDir("gemination-studio-legacy-");
    const updatedAt = "2026-11-01T00:00:00.000Z";
    writeFileSync(join(configDir, "studio-state.json"), JSON.stringify({
      default: { lastRoot: ws, geminiChatUrl: "https://gemini.google.com/u/1/app", updatedAt },
      other: { lastRoot: null, geminiChatUrl: "https://gemini.google.com/app/kept-chat", updatedAt },
    }));
    expect(readStudioState(configDir, "default")).toEqual({ profile: "default", lastRoot: ws, geminiChatUrl: null, updatedAt });
    expect(updateStudioState(configDir, "default", { lastRoot: null })).toMatchObject({ lastRoot: null, geminiChatUrl: null });
    expect(readStudioState(configDir, "other")).toMatchObject({ geminiChatUrl: "https://gemini.google.com/app/kept-chat" });
    expect(() => updateStudioState(configDir, "default", { geminiChatUrl: "https://gemini.google.com/u/1/app" })).toThrow();
  });

  test("OAuth status observes successful tools and lists masked receipts only for approved folders", async () => {
    const ws1 = realpathSync(makeTempDir("gemination-studio-file-ws1-"));
    const ws2 = realpathSync(makeTempDir("gemination-studio-file-ws2-"));
    const configDir = makeTempDir("gemination-studio-observation-");
    const config = { ...defaultConfig(), port: 0, roots: [ws1, ws2], allowWrite: false, shieldSecrets: true };
    const oauth = new OAuthServer(configDir, config);
    const pin = oauth.resetPin("2345-6789-ABCD");
    const server = startGeminationHttpServer({
      config,
      configDir,
      oauth,
      audit: new AuditLogger(configDir),
      processManager: new ProcessManager(),
    });
    try {
      const status = () => getStudioStatus(server.studioBaseUrl);
      const base = server.localBaseUrl;
      const clientName = "Studio test client";
      const redirectUri = "https://oauth-redirect.googleusercontent.com/r/studio-observation";
      const register = await fetch(`${base}/oauth/register`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ client_name: clientName, redirect_uris: [redirectUri] }),
      });
      expect(register.status).toBe(201);
      const { client_id: clientId } = (await register.json()) as { client_id: string };
      const verifier = "studio_test_verifier_abcdefghijklmnopqrstuvwxyz";
      const approve = await fetch(`${base}/oauth/authorize`, {
        method: "POST",
        redirect: "manual",
        body: new URLSearchParams({
          response_type: "code",
          client_id: clientId,
          redirect_uri: redirectUri,
          code_challenge: createHash("sha256").update(verifier).digest("base64url"),
          code_challenge_method: "S256",
          decision: "approve",
          pin,
        }),
      });
      expect(approve.status).toBe(302);
      const code = new URL(approve.headers.get("location")!).searchParams.get("code")!;
      const exchange = await fetch(`${base}/oauth/token`, {
        method: "POST",
        body: new URLSearchParams({
          grant_type: "authorization_code",
          client_id: clientId,
          redirect_uri: redirectUri,
          code,
          code_verifier: verifier,
        }),
      });
      expect(exchange.status).toBe(200);
      const { access_token: token } = (await exchange.json()) as { access_token: string };
      expect((await status()).oauthSummary).toMatchObject({ connectionState: "token_issued", lastSuccessfulMcpRequest: null });

      const mcp = async (method: string, params?: Record<string, unknown>) => {
        const res = await fetch(`${base}/mcp`, {
          method: "POST",
          headers: {
            Authorization: `Bearer ${token}`,
            "Content-Type": "application/json",
            Accept: "application/json, text/event-stream",
          },
          body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }),
        });
        expect(res.status).toBe(200);
        return (await res.json()) as { result: { isError?: boolean; tools?: { name: string }[] } };
      };
      expect((await mcp("tools/list")).result.tools?.some(({ name }) => name === "write_file")).toBe(true);
      const path = join(ws1, "sk-proj-abcdefghijklmnopqrstuvwxyz0123456789ABCD.txt");
      const write = { name: "write_file", arguments: { path, content: "hello\n", append: true } };
      expect((await mcp("tools/call", write)).result.isError).toBe(true);
      const unused = await status();
      expect(unused.oauthSummary).toMatchObject({ connectionState: "token_issued", lastSuccessfulMcpRequest: null });
      expect(unused.fileReceipts).toEqual([]);

      const html = await (await fetch(server.studioBaseUrl)).text();
      const csrf = html.match(/<meta name="gemination-csrf" content="([a-f0-9]+)">/)![1]!;
      const post = (route: string, body: Record<string, unknown>) => fetch(`${server.studioBaseUrl}${route}`, {
        method: "POST",
        headers: { "Content-Type": "application/json", "X-Gemination-Local-Token": csrf },
        body: JSON.stringify(body),
      });
      expect((await post("/_local/settings", { allowWrite: true })).status).toBe(200);
      expect((await mcp("tools/call", write)).result.isError).not.toBe(true);
      const connected = await status();
      expect(connected.oauthSummary).toMatchObject({
        connectionState: "connected",
        lastSuccessfulMcpRequest: { clientId, clientName },
      });
      expect(connected.fileReceipts).toHaveLength(1);
      const first = connected.fileReceipts![0]!;
      expect(first).toMatchObject({
        tool: "write_file",
        path: join(ws1, "[OpenAI key hidden].txt"),
        beforeSha256: null,
        afterSha256: createHash("sha256").update("hello\n").digest("hex"),
        changed: true,
      });
      expect((await mcp("tools/call", write)).result.isError).not.toBe(true);
      expect((await status()).fileReceipts?.[0]).toMatchObject({ changed: false, duplicateOf: first.operationId });
      expect(readFileSync(path, "utf8")).toBe("hello\n");

      expect((await post("/_local/roots", { action: "remove", path: ws1 })).status).toBe(200);
      expect((await status()).fileReceipts).toEqual([]);
      expect((await post("/_local/revoke-all", {})).status).toBe(200);
      expect((await status()).oauthSummary.lastSuccessfulMcpRequest).toBeNull();
    } finally {
      await server.stop();
    }
  });

  test("lists the recent receipts of the selected folder however many other folders have newer ones", async () => {
    const ws1 = realpathSync(makeTempDir("gemination-studio-selected-ws1-"));
    const ws2 = realpathSync(makeTempDir("gemination-studio-selected-ws2-"));
    const ws3 = realpathSync(makeTempDir("gemination-studio-selected-ws3-"));
    const configDir = makeTempDir("gemination-studio-selected-");
    const config = { ...defaultConfig(), port: 0, roots: [ws1, ws2, ws3] };
    const record = (path: string) => withFileReceiptWriter(configDir, (recordReceipt) => recordReceipt({
      tool: "write_file",
      path,
      beforeSha256: null,
      afterSha256: createHash("sha256").update("x").digest("hex"),
      bytes: 1,
      changed: true,
    }));
    const first = record(join(ws1, "first.txt"));
    const second = record(join(ws2, "second.txt"));
    for (let i = 0; i < 25; i++) record(join(ws3, `other-${i}.txt`));
    updateStudioState(configDir, "default", { lastRoot: ws2 });
    const server = startGeminationHttpServer({
      config,
      configDir,
      oauth: new OAuthServer(configDir, config),
      audit: new AuditLogger(configDir),
      processManager: new ProcessManager(),
    });
    try {
      expect((await getStudioStatus(server.studioBaseUrl)).fileReceipts).toEqual([second]);

      updateStudioState(configDir, "default", { lastRoot: null });
      // Without a saved choice Studio selects the first approved folder.
      expect((await getStudioStatus(server.studioBaseUrl)).fileReceipts).toEqual([first]);
    } finally {
      await server.stop();
    }
  });
});
