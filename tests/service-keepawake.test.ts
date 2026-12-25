import { afterEach, describe, expect, spyOn, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { parseCliArgs } from "../src/cli.ts";
import {
  installBackgroundService,
  renderLaunchAgentPlist,
  renderSystemdUserUnit,
  renderWindowsStartupVbs,
} from "../src/service.ts";

const tempDirs: string[] = [];

function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  for (const dir of tempDirs.splice(0)) {
    rmSync(dir, { recursive: true, force: true });
  }
});

describe("service keepAwake & --no-load", () => {
  test("renderLaunchAgentPlist omits --no-caffeinate when keepAwake is true or omitted", () => {
    const cfgDir = makeTempDir("gemination-ka-cfg-");

    const plistTrue = renderLaunchAgentPlist({
      projectRoot: process.cwd(),
      configDir: cfgDir,
      port: 3847,
      tunnelMode: "tailscale",
      bunPath: "/opt/homebrew/bin/bun",
      keepAwake: true,
    });
    expect(plistTrue).toContain("<string>--no-prompt</string>");
    expect(plistTrue).toContain("<string>--tunnel</string>");
    expect(plistTrue).toContain("<string>tailscale</string>");
    expect(plistTrue).toContain("<key>ThrottleInterval</key>\n    <integer>5</integer>");
    expect(plistTrue).toContain("<key>KeepAlive</key>\n    <true/>");
    expect(plistTrue).not.toContain("SuccessfulExit");
    expect(plistTrue).not.toContain("--no-caffeinate");

    const plistDefault = renderLaunchAgentPlist({
      projectRoot: process.cwd(),
      configDir: cfgDir,
      port: 3847,
      tunnelMode: "tailscale",
      bunPath: "/opt/homebrew/bin/bun",
    });
    expect(plistDefault).not.toContain("--no-caffeinate");
  });

  test("renderLaunchAgentPlist includes --no-caffeinate when keepAwake is false", () => {
    const cfgDir = makeTempDir("gemination-ka-false-");

    const plistFalse = renderLaunchAgentPlist({
      projectRoot: process.cwd(),
      configDir: cfgDir,
      port: 3847,
      tunnelMode: "tailscale",
      bunPath: "/opt/homebrew/bin/bun",
      keepAwake: false,
    });
    expect(plistFalse).toContain("<string>--no-prompt</string>");
    expect(plistFalse).toContain("<string>--no-caffeinate</string>");
  });

  test("systemd and Windows Startup templates also respect keepAwake", () => {
    const cfgDir = makeTempDir("gemination-ka-xplat-");

    const unitAwake = renderSystemdUserUnit({
      projectRoot: process.cwd(),
      configDir: cfgDir,
      port: 3847,
      tunnelMode: "none",
      bunPath: "/usr/local/bin/bun",
      platform: "linux",
      keepAwake: true,
    });
    expect(unitAwake).not.toContain("--no-caffeinate");

    const unitNoAwake = renderSystemdUserUnit({
      projectRoot: process.cwd(),
      configDir: cfgDir,
      port: 3847,
      tunnelMode: "none",
      bunPath: "/usr/local/bin/bun",
      platform: "linux",
      keepAwake: false,
    });
    expect(unitNoAwake).toContain('"--no-caffeinate"');

    const vbsAwake = renderWindowsStartupVbs({
      projectRoot: process.cwd(),
      configDir: cfgDir,
      port: 3847,
      tunnelMode: "none",
      bunPath: "C:\\Users\\demo\\.bun\\bin\\bun.exe",
      platform: "win32",
      keepAwake: true,
    });
    expect(vbsAwake).not.toContain("--no-caffeinate");

    const vbsNoAwake = renderWindowsStartupVbs({
      projectRoot: process.cwd(),
      configDir: cfgDir,
      port: 3847,
      tunnelMode: "none",
      bunPath: "C:\\Users\\demo\\.bun\\bin\\bun.exe",
      platform: "win32",
      keepAwake: false,
    });
    expect(vbsNoAwake).toContain("--no-caffeinate");
  });

  test("skipServiceControl: true writes plist to temp dir without invoking launchctl", () => {
    const cfgDir = makeTempDir("gemination-noload-cfg-");
    const agentsDir = makeTempDir("gemination-noload-agents-");
    const spawnSpy = spyOn(Bun, "spawnSync");

    try {
      const status = installBackgroundService({
        projectRoot: process.cwd(),
        configDir: cfgDir,
        port: 3847,
        tunnelMode: "tailscale",
        profile: "test-noload",
        launchAgentsDir: agentsDir,
        platform: "darwin",
        keepAwake: true,
        skipServiceControl: true,
      });

      expect(status.kind).toBe("launchagent");
      expect(status.installed).toBe(true);
      expect(status.checked).toBe(false);
      expect(status.loaded).toBe(false);
      expect(status.plistPath).toBe(join(agentsDir, "com.gemination.agent.test-noload.plist"));
      expect(existsSync(status.plistPath)).toBe(true);

      const content = readFileSync(status.plistPath, "utf8");
      expect(content).toContain("<string>com.gemination.agent.test-noload</string>");
      expect(content).not.toContain("--no-caffeinate");

      // Ensure launchctl was never invoked (no bootout, bootstrap, kickstart, or print).
      expect(spawnSpy).not.toHaveBeenCalled();
    } finally {
      spawnSpy.mockRestore();
    }
  });

  test("re-installing with keepAwake: true cleanly overwrites stale --no-caffeinate plist", () => {
    const cfgDir = makeTempDir("gemination-stale-cfg-");
    const agentsDir = makeTempDir("gemination-stale-agents-");

    const first = installBackgroundService({
      projectRoot: process.cwd(),
      configDir: cfgDir,
      port: 3847,
      tunnelMode: "none",
      launchAgentsDir: agentsDir,
      platform: "darwin",
      keepAwake: false,
      skipServiceControl: true,
    });
    expect(readFileSync(first.plistPath, "utf8")).toContain("--no-caffeinate");

    const second = installBackgroundService({
      projectRoot: process.cwd(),
      configDir: cfgDir,
      port: 3847,
      tunnelMode: "none",
      launchAgentsDir: agentsDir,
      platform: "darwin",
      keepAwake: true,
      skipServiceControl: true,
    });
    expect(second.plistPath).toBe(first.plistPath);
    expect(readFileSync(second.plistPath, "utf8")).not.toContain("--no-caffeinate");
  });

  test("parseCliArgs parses --no-load cleanly and rejects malformed flags", () => {
    const withNoLoad = parseCliArgs(["service", "install", "--no-load"]);
    expect(withNoLoad.command).toBe("service");
    expect(withNoLoad.subArgs).toEqual(["install"]);
    expect(withNoLoad.noLoad).toBe(true);
    expect(withNoLoad.noCaffeinate).toBe(false);

    const withoutNoLoad = parseCliArgs(["service", "install"]);
    expect(withoutNoLoad.command).toBe("service");
    expect(withoutNoLoad.subArgs).toEqual(["install"]);
    expect(withoutNoLoad.noLoad).toBe(false);

    const withBoth = parseCliArgs(["service", "install", "--no-load", "--no-caffeinate"]);
    expect(withBoth.noLoad).toBe(true);
    expect(withBoth.noCaffeinate).toBe(true);

    expect(() => parseCliArgs(["service", "install", "--no-loads"])).toThrow("Unknown option");
  });

  test("rejects malformed control characters in service options before writing plist", () => {
    const cfgDir = makeTempDir("gemination-malformed-cfg-");
    const agentsDir = makeTempDir("gemination-malformed-agents-");

    expect(() =>
      installBackgroundService({
        projectRoot: "/tmp/bad\npath",
        configDir: cfgDir,
        port: 3847,
        tunnelMode: "none",
        launchAgentsDir: agentsDir,
        platform: "darwin",
        keepAwake: true,
        skipServiceControl: true,
      }),
    ).toThrow("Invalid control characters");
  });

  test("refuses live service install/uninstall when running under GEMINATION_SERVICE_MODE=1 without --no-load", () => {
    const cfgDir = makeTempDir("gemination-self-svc-");
    const prevMode = process.env.GEMINATION_SERVICE_MODE;
    process.env.GEMINATION_SERVICE_MODE = "1";
    try {
      expect(() =>
        installBackgroundService({
          projectRoot: process.cwd(),
          configDir: cfgDir,
          port: 3847,
          tunnelMode: "none",
          platform: "darwin",
          keepAwake: true,
        }),
      ).toThrow(/GEMINATION_SERVICE_MODE=1/);
    } finally {
      if (prevMode === undefined) delete process.env.GEMINATION_SERVICE_MODE;
      else process.env.GEMINATION_SERVICE_MODE = prevMode;
    }
  });

  test("CLI service install --no-load forwards config.keepAwake in isolated HOME without loading", () => {
    if (process.platform !== "darwin") return;

    const fakeHome = makeTempDir("gemination-cli-home-");
    const cfgDir = join(fakeHome, ".config", "gemination");
    const workspaceRoot = makeTempDir("gemination-cli-root-");
    const cliEntry = resolve(import.meta.dir, "..", "src", "cli.ts");

    // 1. config.keepAwake = true -> plist omits --no-caffeinate
    const cfgPath = join(cfgDir, "config.json");
    mkdirSync(cfgDir, { recursive: true });
    writeFileSync(
      cfgPath,
      JSON.stringify({
        roots: [workspaceRoot],
        port: 3847,
        tunnelMode: "none",
        keepAwake: true,
      }),
      "utf8",
    );

    const runTrue = Bun.spawnSync(
      [process.execPath, "run", cliEntry, "service", "install", "--no-load", "--config-dir", cfgDir, "--tunnel", "none"],
      {
        env: { ...process.env, HOME: fakeHome },
        stdout: "pipe",
        stderr: "pipe",
      },
    );
    expect(runTrue.exitCode).toBe(0);
    const stdoutTrue = Buffer.from(runTrue.stdout).toString("utf8");
    expect(stdoutTrue).toContain("Active:     false");

    const plistPath = join(fakeHome, "Library", "LaunchAgents", "com.gemination.agent.plist");
    expect(existsSync(plistPath)).toBe(true);
    const plistTrueXml = readFileSync(plistPath, "utf8");
    expect(plistTrueXml).not.toContain("--no-caffeinate");

    // Validate XML with plutil on macOS
    const lint = Bun.spawnSync(["plutil", "-lint", plistPath], { stdout: "pipe", stderr: "pipe" });
    expect(lint.exitCode).toBe(0);

    // 2. config.keepAwake = false -> plist includes --no-caffeinate
    writeFileSync(
      cfgPath,
      JSON.stringify({
        roots: [workspaceRoot],
        port: 3847,
        tunnelMode: "none",
        keepAwake: false,
      }),
      "utf8",
    );

    const runFalse = Bun.spawnSync(
      [process.execPath, "run", cliEntry, "service", "install", "--no-load", "--config-dir", cfgDir, "--tunnel", "none"],
      {
        env: { ...process.env, HOME: fakeHome },
        stdout: "pipe",
        stderr: "pipe",
      },
    );
    expect(runFalse.exitCode).toBe(0);
    const plistFalseXml = readFileSync(plistPath, "utf8");
    expect(plistFalseXml).toContain("<string>--no-caffeinate</string>");
  });
});
