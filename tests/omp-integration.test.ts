import { afterEach, describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  getOmpIntegrationPaths,
  installOmpIntegration,
  OMP_MANAGED_MARKER,
  uninstallOmpIntegration,
} from "../src/omp-integration.ts";

const tempDirs: string[] = [];

function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  while (tempDirs.length > 0) {
    rmSync(tempDirs.pop()!, { recursive: true, force: true });
  }
});

describe("OMP integration (src/omp-integration.ts)", () => {
  test("places the agent beside the omp mcp.json and the skill under ~/.agents/skills", () => {
    const home = makeTempDir("gemination-omp-home-");
    const paths = getOmpIntegrationPaths({ homeDir: home, env: {} });
    expect(paths.agentPath).toBe(join(home, ".omp", "agent", "agents", "gemination.md"));
    expect(paths.skillPath).toBe(join(home, ".agents", "skills", "gemination", "SKILL.md"));

    const agentDir = getOmpIntegrationPaths({
      homeDir: home,
      env: { PI_CODING_AGENT_DIR: join(home, "elsewhere") },
    });
    expect(agentDir.agentPath).toBe(join(home, "elsewhere", "agents", "gemination.md"));
    expect(agentDir.skillPath).toBe(join(home, ".agents", "skills", "gemination", "SKILL.md"));
  });

  test("installs an agent that can reach the MCP tools and a skill naming the host contract", () => {
    const home = makeTempDir("gemination-omp-install-");
    const result = installOmpIntegration({ homeDir: home, env: {} });

    const agent = readFileSync(result.agentPath, "utf8");
    expect(agent).toContain("name: gemination");
    expect(agent).toContain("autoloadSkills: gemination");
    expect(agent).toContain("mcp__gemination__search_tools");
    expect(agent).toContain("mcp__gemination__execute_code");
    expect(agent).toContain("tools: read, grep, glob");
    const skill = readFileSync(result.skillPath, "utf8");
    expect(skill).toContain("mcp__gemination__*");
    expect(skill).toContain("## Composing with omp-superkit");
    expect(skill).toContain("/superstack");
    expect(skill).toContain("## Prompt register");
    expect(skill).toContain(OMP_MANAGED_MARKER);
  });

  test("backs up a replaced file and uninstall leaves a user-authored file alone", () => {
    const home = makeTempDir("gemination-omp-owned-");
    const paths = getOmpIntegrationPaths({ homeDir: home, env: {} });
    mkdirSync(join(home, ".omp", "agent", "agents"), { recursive: true });
    writeFileSync(paths.agentPath, "---\nname: gemination\n---\nmine\n", "utf8");

    const result = installOmpIntegration({ homeDir: home, env: {} });
    expect(result.agentBackupPath).toBe(`${paths.agentPath}.gemination.bak`);
    expect(readFileSync(result.agentBackupPath!, "utf8")).toContain("mine");

    writeFileSync(paths.agentPath, "---\nname: gemination\n---\nhand-written\n", "utf8");
    const uninstall = uninstallOmpIntegration({ homeDir: home, env: {} });
    expect(uninstall.agentRemoved).toBe(false);
    expect(existsSync(paths.agentPath)).toBe(true);
    expect(uninstall.skillRemoved).toBe(true);
    expect(existsSync(paths.skillPath)).toBe(false);
  });
});
